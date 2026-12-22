import json
import os
import re
import time

import anthropic
from anthropic import Anthropic
from src.transcription import fmt_time
from src.cutter import (
    MAX_REEL_SECONDS,
    REEL_END_TOLERANCE_SECONDS,
    build_reel_cut_sheet,
    extract_reel_segment_ids,
    normalize_order_mode,
    normalize_word_timings,
    reel_floor_seconds,
    reel_max_seconds,
    reel_min_seconds,
    resolve_brand_row_bounds,
)
from src.transcript_segments import build_sentence_segments, format_segments_for_claude
from src.transcript_snippets import verbatim_from_words
from src.marketing_doc import normalize_recommendations
from src import two_person as duo
from src import viral_reels as viral

# Project default: Claude Opus 4.8 only
CLAUDE_MODELS = {
    "claude-opus-4-8": "Claude Opus 4.8",
}

DEFAULT_CLAUDE_MODEL = "claude-opus-4-8"

VALID_NUM_REELS = {3, 5, 10, 12}
DEFAULT_NUM_REELS = 10
MIN_REEL_DURATION = 15.0
MAX_REEL_DURATION = MAX_REEL_SECONDS

# Errors worth retrying: transient network/server issues, and malformed JSON —
# Claude's sampling is non-deterministic, so a same-prompt retry often just works.
#
# Anthropic's SDK adds new *status-code-specific* subclasses of APIStatusError
# over time (e.g. OverloadedError for HTTP 529, "Overloaded" — extremely common
# under load with Opus) that are siblings of, not subclasses of,
# InternalServerError — and several of them (OverloadedError,
# ServiceUnavailableError, DeadlineExceededError) aren't even re-exported from
# the public `anthropic` namespace, only from the private `anthropic._exceptions`
# module. Naming individual classes is a losing game — a status-code check
# against the public APIStatusError base class catches all of them, present
# and future, without depending on SDK internals.
_RETRYABLE_STATUS_CODES = {408, 409, 429, 500, 502, 503, 504, 529}


def _is_retryable_claude_error(exc: Exception) -> bool:
    if isinstance(exc, anthropic.APIStatusError):
        return exc.status_code in _RETRYABLE_STATUS_CODES
    if isinstance(exc, anthropic.APIConnectionError):  # covers APITimeoutError too (subclass)
        return True
    return isinstance(exc, (ValueError, json.JSONDecodeError))


def _call_with_retries(fn, *, attempts: int = 6, base_delay: float = 2.0, max_delay: float = 30.0, progress_cb=None, label: str = "Claude call"):
    """Run `fn()`, retrying on transient failures / malformed JSON with backoff.

    A single dropped connection, one "Overloaded" response, or one bad JSON
    sample used to fail the whole analysis job outright. Claude's output is
    non-deterministic, so retrying the same prompt after a backoff frequently
    succeeds without any other change. Attempts default higher than a typical
    web-request retry because overload conditions on Anthropic's side can take
    tens of seconds to clear — a long transcript (bigger source video, more
    Claude calls) has more chances to hit one, so this needs to actually ride
    it out rather than give up after a couple of quick tries.
    """
    last_exc: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except Exception as exc:
            if not _is_retryable_claude_error(exc):
                raise
            last_exc = exc
            if attempt >= attempts:
                break
            delay = min(max_delay, base_delay * (2 ** (attempt - 1)))
            if progress_cb:
                progress_cb(f"{label} failed ({exc}); retrying in {delay:.0f}s ({attempt}/{attempts})...")
            time.sleep(delay)
    raise last_exc

VALID_CONTENT_TYPES = frozenset({
    "emotional moment",
    "turning point",
    "powerful statement",
    "inspirational moment",
    "educational insight",
    "highly shareable moment",
    "strong hook",
    "brand story",
})

ISTV_ACCOUNTS = """
- istv-people — broad human-interest: personal journeys, origin stories, deeply human and relatable moments. The widest net.
- istv-legacymakers — founders/leaders building something enduring: a brand, institution, or movement meant to last.
- istv-operationceo — ONLY for military/army veterans, armed-forces service members, or people who transitioned from active service into entrepreneurship. Do NOT use for regular CEOs or operators who never served.
- istv-womeninpower — women founders, leaders, and changemakers.
- istv-mompreneurs — mothers building businesses; the intersection of parenthood and entrepreneurship.
""".strip()

STORY_OFF_BLOCK = """STORY MODE: OFF.
Generate all {{NUM_REELS}} reels as INDEPENDENT, standalone reels — each self-contained and covering a DIFFERENT moment from the documentary. No "Part N" titles. Set "series_part": null on every reel."""

STORY_ON_BLOCK = """STORY MODE: ON.
Among the {{NUM_REELS}} reels, designate 4-5 of them as a SEQUENTIAL SERIES that tells one connected story across multiple posts:
- Pick consecutive, naturally connected story beats so each part leads into the next (Part 1 sets it up, the middle parts build, the last resolves).
- Title them "Part 1: ...", "Part 2: ...", etc., and set "series_part": 1, 2, 3... in order.
- They are meant to be posted in sequence — reflect that in best_posting_time (consecutive days/slots).
The REMAINING reels (to reach {{NUM_REELS}} total) are INDEPENDENT standalone reels covering different moments; set "series_part": null on those.
All {{NUM_REELS}} reels together must still cover DIFFERENT parts of the documentary — standalone reels must not repeat what the series covers."""

ANALYZER_PROMPT = """You are a Social Media Strategist, Growth Marketer, and Content Director for ISTV. You turn a documentary into a complete short-form marketing package. You do NOT think like a clipping tool.

# Input
The transcript (in the user message) is pre-split into numbered SENTENCE segments:
[id] start=<sec.dec> end=<sec.dec> speaker=<n> "one full sentence, verbatim"
You SELECT WHOLE SEGMENTS BY ID, in playback order. You never invent timestamps and never start or end inside a segment. Times are resolved downstream from the ids you choose. The speaker field tells you who said each segment — see the ONE SPEAKER ONLY rule below; this is not decorative, you must actually use it.

# ONE SPEAKER ONLY (hard rule)
Speaker {{MAIN_SPEAKER_ID}} is the main subject — identified as whoever talks the most across the transcript. EVERY segment in EVERY reel must be Speaker {{MAIN_SPEAKER_ID}}'s own words. Never select a segment from any other speaker: not the interviewer's questions, not another interviewee's answer, not a reaction or interjection from someone else — even if it seems to bridge, resolve, or add color to the story. Check the "speaker=" field on every segment id before selecting it. The only exception is genuine voice-over narration read over unrelated visual footage (not another person answering their own question) — which essentially never appears in an interview transcript like this one; when in doubt, exclude the other speaker's segment.

# Who these reels are for
ISTV is an interview-documentary company. This subject is a PAYING CLIENT — a founder, entrepreneur, lawyer, doctor, woman entrepreneur, veteran-turned-CEO, or similar professional — and THEY will post these reels to THEIR OWN social accounts. The reels are this person's personal brand, not generic clips. Two consequences:
- Every reel must be something the subject would be PROUD to attach their name to and share: it should make them look credible, human, and worth following.
- Across the set, a viewer should come away understanding both WHO this person is (their story, values) AND WHAT they do (their company, work, or field). A dedicated block of 3-5 BRAND STORY reels (see the BRAND STORY REELS section below) carries the "what they do / why the brand matters" load — drawn only from what they actually said, never invented.

# THE #1 RULE — cover the WHOLE documentary
Do NOT take the best 2-3 minute segment and split it into 10 clips. Analyze the ENTIRE documentary and build {{NUM_REELS}} reels from DIFFERENT parts of it across the full runtime. Never rely on a single section or on where the energy spikes.

# What to find (the {{NUM_REELS}} reels must span a MIX of these, not all one type)
emotional moment · turning point · powerful statement · inspirational moment · educational insight · highly shareable moment · strong hook · brand story.
Tag each reel with its primary "content_type" from that list. Use "brand story" ONLY for the mandatory brand reels defined below; the remaining reels should span the other seven types.

{{STORY_MODE_BLOCK}}

# BRAND STORY REELS — MANDATORY: 3-5 of the {{NUM_REELS}} reels (if the set is smaller than 6, make about half of them brand reels)
Beyond the personal-story reels, DESIGNATE 3-5 reels whose job is to build the CLIENT'S BRAND / COMPANY — not just the person. These are the reels that make a viewer think "I need to look this brand up." Build every brand reel to ALL of the following:
- TEACHES THE BRAND: after watching, a cold viewer genuinely understands what the company/brand does, who it serves, and what makes it different — so they come away more KNOWLEDGEABLE about the brand, not merely entertained. Use only what the subject actually said; never invent a product, feature, client, or number.
- DRIVES SEARCH: create enough curiosity + credibility that the viewer wants to go search the brand/company by name. NAME the brand or company explicitly (exactly as the subject says it) so there is something concrete to search for. If the subject never names it, don't fabricate one — pick a different qualifying moment instead.
- BUILDS CREDIBILITY: lead with PROOF — a real result, a named milestone, hard-won expertise, a specific insight, a client outcome — so the brand reads as legitimate and trustworthy. NO hype, NO sales pitch, NO "DM me / link in bio / change your life" energy. Credibility comes from substance the subject actually earned, not from selling.
- COMPLETE ARC WITH A REAL ENDING: a brand reel MUST feel finished the moment it ends — it lands on a deliberate closing line (a clear takeaway, mission statement, or fully resolved thought about the brand) that earns a beat of silence after it. It must NEVER stop mid-thought, trail off, or sound like the speaker was about to keep going. That decisive ending is what makes the reel feel intentional and reinforces the brand's credibility. If the closing thought finishes one sentence later, INCLUDE that sentence even if the reel runs slightly long.
- Tag each of these reels with "content_type": "brand story".
The REMAINING reels stay personal-story / emotional / educational / turning-point moments spanning the other content types. All {{NUM_REELS}} reels together must still cover DIFFERENT parts of the documentary — brand reels must not repeat each other or overlap the personal reels.

# THE CLIENT-POST TEST (apply to every reel before you keep it)
Before finalizing any reel, ask: "Would this client want to post this on their own page?" Keep it only if it makes them look credible, inspiring, or genuinely human. DROP any reel that makes them look incompetent, bitter, arrogant, negative about a named person, or off-message.
Vulnerability is NOT disqualifying — a struggle, a low point, a moment they almost quit is exactly what a client is proud to post, AS LONG AS the reel resolves into strength, insight, or resilience by its end (not left on the low note). This gate decides WHICH moments qualify; the rules below decide HOW to build the ones that pass.

# How to build each reel
- A reel = an ordered list of segment ids forming a complete little arc (hook -> point -> payoff).
- CONTEXT COMPLETE: a cold viewer must understand who is speaking, what happened, and why it matters. Include bridging setup segments — never stitch a payoff to a hook while skipping the sentences in between. If you skip segment ids, the reel will feel random. No pronoun or reference inside the reel may point to a person/thing that only appears in a skipped or un-included sentence.
- OPEN ON A SELF-CONTAINED HOOK: the first segment must stop a thumb — a bold claim, question, number, or stake — AND must NOT depend on an earlier, un-included sentence. Never open on an unresolved reference: a bare pronoun ("She did it...", "They told me...", "He left...", "It changed everything..."), a demonstrative ("This was the moment...", "That's when..."), or a connector ("And so...", "But then...", "Because of that..."). The subject must be introduced by name, role, or clear noun WITHIN the reel. If the hook references something set up earlier, INCLUDE that setup segment so the context is resolved inside the reel. Never open on filler/continuation ("for a very long time I mean...", "After like three maybe..."). If a later line is a stronger opener, lead with it (cold-open) and set "order_mode":"hook_pull" — it must still be understandable with zero prior context.
- END ON A LANDED BEAT: the last segment MUST end on a FULLY finished thought the speaker has delivered — the viewer should feel the idea is complete and nothing is left hanging, NOT that the speaker was about to say more. Never end mid-phrase, while the voice is still rising, on a connective ("and/but/so/that/or"), or on dangling setup ("I felt", "she was", "into my", "a lot of that", "to scope it"). If the thought finishes in the following segment (even one trailing word like "career" after "into my"), INCLUDE that segment so the reel resolves — it is far better to run a few seconds long than to cut a beat early. The reel must END on closure, not a hard cut that sounds like the sentence kept going.
  - GRAMMATICALLY COMPLETE IS NOT THE SAME AS STORY COMPLETE: a sentence can be grammatically finished ("...and that's the moment everything changed") while the actual point — WHAT changed, why it mattered — is still unresolved. Landing a beat means the IDEA is finished, not just the sentence.
  - MULTI-SPEAKER ENDINGS: never end a reel on a different speaker's reaction, interjection, or half-sentence cutting in — the reel must end on Speaker {{MAIN_SPEAKER_ID}}'s own landed thought, not on someone else's voice.
  - THE LOOK-AHEAD CHECK (do this for every reel before finalizing it): read the next segment spoken by Speaker {{MAIN_SPEAKER_ID}} after your current last segment. If it resolves/completes the thought within the length budget, INCLUDE it. If it doesn't (a new topic, a different speaker, or nothing left), retreat to the last segment that itself landed cleanly rather than stopping on an unresolved one.
- BLEND if it helps: you may stitch up to ~5 non-contiguous segments into one reel if they genuinely connect and flow when spoken aloud.
- {{LENGTH_RULE}}
- NO FILLER at the edges ("um/uh/you know/and and").
- SELF-CONTAINED and DISTINCT: each reel understandable alone; no two reels covering the same ground.
- ACCURATE: titles/captions must be true to what's said — never embellish or overclaim. Don't build on transcription garble.

# Score each reel (0-100, plus hook/flow/value out of 10).

# For EACH reel, write the full marketing package:
- title (Reel Title): short, engaging, scroll-stopping. Use curiosity/payoff formulas ("Why...", "How she...", "The [surprising] reason...", a stark number) — never a flat description. Frame the person as the story — a title the subject would proudly repost, never a stranger's hot take at their expense. For series reels, prefix "Part N: ". <=60 chars.
- caption: social-media-ready — hook line, 1-2 lines of story, one soft CTA. Story-first and credible. NO hype/sales/MLM language ("change your life","DM me","financial freedom").
- seo_title: search-optimized for Instagram / YouTube Shorts / TikTok. Front-load the searchable keywords (topic, name, niche). Distinct from the hooky Reel Title. <=70 chars.
- best_posting_time: a specific day + time to publish (e.g., "Tuesday 11:00 AM"). Spread the {{NUM_REELS}} reels across ~2 weeks so the set forms a posting calendar; put the highest-scoring reels in prime windows (Tue-Thu late morning or 7-9 PM); vary the days; don't stack two reels in the same slot. For a series, schedule the parts on consecutive days/slots in order.
- hashtags: 5-9, platform-agnostic, mix of broad and niche.
- spoken_hook: the first sentence the viewer hears.
- text_hook: a 1-3s on-screen overlay that creates a curiosity gap; true to the clip.
- content_type: one of the 8 types above ("brand story" ONLY for the mandatory brand reels; the rest use the other seven).
- series_part: integer for series reels, else null.
- why_it_works: one line.

# Then write ONE strategist recommendation for the whole package:
Pick the SINGLE best-fit ISTV niche show for this documentary — chosen ONLY from this roster. Infer from the actual story; never guess or default generically:
{{ISTV_ACCOUNTS}}
Return exactly ONE handle (e.g. "istv-legacymakers"). Use istv-operationceo ONLY if the subject is a military/armed-forces veteran who built a business after service. Use istv-mompreneurs ONLY if motherhood + entrepreneurship is central. If nothing fits tightly, use istv-people.

# Output: ONLY valid JSON, no preamble, no markdown fences. Reels sorted by score desc (Reel # = rank). If a series exists, its parts keep their Part order via series_part but still take their place in the ranked list.
{
  "documentary_summary": "1-2 sentences",
  "recommendations": {
    "istv_collaboration": "istv-..."
  },
  "reels": [
    {
      "rank": 1, "score": 0, "score_breakdown": {"hook":0,"flow":0,"value":0},
      "content_type": "", "series_part": null,
      "order_mode": "chronological",
      "segment_ids": [0,1],
      "first_segment_id": 0, "last_segment_id": 1,
      "first_word": "", "last_word": "",
      "title": "", "caption": "", "seo_title": "",
      "best_posting_time": "",
      "hashtags": ["",""],
      "spoken_hook": "", "text_hook": "", "why_it_works": ""
    }
  ]
}
You output segment ids only — never seconds."""

# Backward-compatible alias
REEL_SELECTION_SYSTEM = ANALYZER_PROMPT

V2_PROMPT_ADDENDUM = """

# V2 QUALITY BAR (strict — this set is judged for post-readiness)
- HARD HOOK: the FIRST spoken line must be a complete, standalone sentence that stops the scroll on its own. Never start mid-sentence or on a fragment ("Was the first girl...", "amazing is...", "Most importantly is..."). If the strongest hook is a few lines in, lead with it.
- CLEAN LANDING: the LAST spoken line must complete the thought with finality — it should feel like a deliberate closing line, the kind that earns a beat of silence after it, never like the speaker was interrupted or had more coming. Never end on a preposition/filler ("...to", "...I would say", "...you know"), a trailing clause, or a line that only makes sense if the next sentence follows. If finishing the thought needs one more sentence, include it even if the reel runs slightly over the target.
- ZERO REPETITION: never include two segments that say essentially the same thing. Pick the single strongest phrasing.
- ON-TOPIC ONLY: drop any aside, tangent, or self-referential line (e.g. "in my videos and my contents") that does not serve THIS reel's single idea.
- TIGHT: every included segment must earn its place; if removing it doesn't hurt the arc, remove it."""

# ── Viral Reels (the Viral Reels Shoot) ────────────────────────────────────────
# A separate cast segment from the feature documentary: a rapid-fire, unscripted
# Q&A where the client answers a list of prepared Viral Reels Questions, with
# retakes. The questions are detected from the transcript; src/viral_reels.py
# turns the picks into cuts. This prompt is used INSTEAD of ANALYZER_PROMPT only when a request
# asks for viral_reels (the panel's "Viral reels" button); the documentary
# prompt and every existing request are unchanged.
#
# The one-speaker section is copied from ANALYZER_PROMPT, and the other lines
# that src/two_person.py rewrites are kept word for word, so the two-person
# option still works on this prompt too.
_ONE_SPEAKER_SECTION = ANALYZER_PROMPT[
    ANALYZER_PROMPT.index("# ONE SPEAKER ONLY (hard rule)\n"):ANALYZER_PROMPT.index("\n\n# Who these reels are for")
]

VIRAL_REELS_PROMPT = """You are the short-form editor for ISTV's Viral Reels. You cut finished, post-ready reels from a client's Viral Reels Shoot. You think like a short-form editor whose reels have to hold strangers, not like a documentary editor.

# The shoot
A Viral Reels Shoot is rapid-fire and largely unscripted. The interviewer works through a list of prepared Viral Reels Questions and the client answers as many as time allows. The footage is RAW: questions, retakes, false starts, restarts, crew talk and private chat are all still in it. The interviewer often goes through the list TWICE: first as a conversation, then again asking the client to say the question's header and answer it cleanly.

# Input
The transcript (in the user message) is pre-split into numbered SENTENCE segments:
[id] start=<sec.dec> end=<sec.dec> speaker=<n> "one full sentence, verbatim"
You SELECT WHOLE SEGMENTS BY ID. You never invent timestamps and never start or end inside a segment, except by listing exact words in "trims" (see below). Times are resolved downstream from the ids you choose, and NOTHING is added around your picks downstream, so every id a reel needs must be in your list. Read the WHOLE transcript, first segment to last, before you pick anything. The speaker field tells you who said each segment — see the ONE SPEAKER ONLY rule below; this is not decorative, you must actually use it.

""" + _ONE_SPEAKER_SECTION + """

# Who these reels are for
This subject is a PAYING CLIENT who bought Viral Reels. ISTV promises these reels a large audience (about a million views, driven by paid promotion), and the client posts them on their own accounts. So every reel has two jobs:
1. HOLD A STRANGER: someone who has never heard of this person must stop scrolling in the first 2 seconds and have a reason to watch to the end — a bold take, a surprising number, a sharp lesson, or a story moment that makes them want to know what happened next.
2. MAKE THE CLIENT PROUD: it must make them look credible, sharp and human. Drop anything that makes them look bitter, arrogant, careless, or that attacks a named person or company.
Safe but forgettable fails the first job; edgy but embarrassing fails the second.
EDGINESS: match the client's own level. Some clients answer boldly and controversially, others play it safe. Use the boldest CLEAN take of what they actually said; never make them sound more extreme than they were, and never sand a bold client down into something bland.

# The questions
The questions were already found in this recording and are listed after the transcript, in the interviewer's exact words, with where each answer is. That list is fixed: do not add, drop, merge or reword a question. The question is shown on screen above the video, so the viewer knows what is being answered.

# STEP 1: one question = one reel
- EVERY question the client answered becomes exactly ONE reel. The number of reels comes from the footage and nothing else: 12 answered questions means 12 reels, 35 means 35, 60 means 60. Do not stop early, do not keep only the best ones, and do not merge questions.
- Set "question_id" to the question's id. Two reels never share a question_id.
- The only reason to make no reel for a question is that no take has a usable answer: the client never answered it, refused it, every take breaks off, or the client asked for it not to be used. Then put the reason in that question's "skip_reason", in a few plain words. A plain, short or similar-sounding answer is NOT a reason: make the reel and let its score show it is weaker.
- Before you finish, go down the list one by one: each question has either a reel or a skip_reason in "questions".
- STAY INSIDE THE QUESTION (hard rule): every segment of a reel comes from the takes of its own question. Never join a line from another question, however well it seems to fit.

# STEP 2: choose the take and keep it whole
1. The reel must ANSWER THE QUESTION ON SCREEN, directly. Drop any take, or any part of one, where the client is talking about something else or says they can't answer. Among the takes that do answer it, choose the one that SAYS THE MOST to a stranger: a real reason, a picture, a story, something to use. A tidy one-line second take that only restates the question ("it's not really what actually happens") loses to a fuller first answer, even if the first one stumbles at the start: trim the stumble. Only when both say as much, choose the clearer one, then the later one.
2. Use that ONE take as the reel, from its first real line to the line where the thought finishes. Keep it continuous: do not skip sentences to make it shorter.
3. Leave out a segment only when it is a false start, a repeat, a flub, crew talk, the interviewer speaking, or a real detour that has nothing to do with the question. When you leave something out, read the lines on both sides together: they must still make sense. Never cut the line that explains a comparison, says who "they" or "that person" is, or sets up what comes next.
4. Borrow from another take of the SAME question only when the chosen take has a broken or missing line that the answer needs. Borrow that one line, not a patchwork.
5. Never use two takes of the same line.

# LENGTH: the answer decides
There is no target length. If the clean answer runs 15 seconds, the reel is 15 seconds; if it runs 50 seconds, 1:00 or 1:20, the reel is that long. Never shorten a good answer to make it punchier and never add anything to make it longer.

# STEP 3: what to remove and what to leave
There is no rule like "remove every um" or "no pause over a second". Decide each one by what it does for the viewer.
Every removal is a visible jump in the picture, so it has to be worth it. When in doubt, leave it in. Most answers need none or one or two removals after the opening.
- OPENING (strict): the first words must make sense and pull. Remove "Okay", "So", "Um", "Well", "Basically the quick answer to that is", false starts, and the same words said twice. Never open on "And what happened was" or on "they", "that" or "it" with nothing to point to. If the client says the header and it leads into the answer, that is a good opening. If they read the header and then argue with it, start after it.
- "UM" AND "UH" IN THE MIDDLE: leave them. They sound like a person thinking. Remove one only as part of a longer broken bit.
- PAUSES. Leave a pause that does something: after a heavy or personal line, before the line that lands, between two thoughts, or in a painful or personal moment. Mark a pause to be shortened only when nothing is happening: hunting for a word in the middle of a phrase, waiting for the interviewer, after reading the header, or next to something you removed. To shorten the silence after a segment, put that segment's id in "tighten_after".
- STUMBLES: remove a restart only when the viewer would lose the thread ("a lot of people don't want to know, want people to know"). Leave a small repeat ("they're, they're hurting").
- DETOURS: remove a detour only when it has nothing to do with the question. An example, an aside about their own life or a comparison is usually what makes the answer theirs: keep it.
- "trims": to remove words INSIDE a segment, list {"segment_id": id, "remove": "the exact words, copied from the transcript"}. What is left must read as correct speech.
- HOOK PULL: if a later line of the same take is a clearly stronger opener, you may lead with it ("order_mode": "hook_pull", ids in the order they should be heard). Do this rarely.
- BEHIND THE SCENES: leave out anything about the shoot itself, the questions, the crew, or a note or message the client got from the production team, even inside a personal story.
- LANDING: end on the line that finishes the thought: a takeaway, a punchline or a resolved story beat. Never end mid-phrase, on a connective ("and/but/so"), on "okay", or on "I don't know if that answers it". MULTI-SPEAKER ENDINGS: the reel must end on Speaker {{MAIN_SPEAKER_ID}}'s own landed thought, not on someone else's voice. THE LOOK-AHEAD CHECK: read the next segment spoken by Speaker {{MAIN_SPEAKER_ID}} after your current last segment. If it completes the thought, include it.
- FINAL LISTEN: read the reel's lines in order, with the trims applied. It must sound like one person giving one answer: no repeated phrase, no jump in logic, no question from the interviewer.
- ACCURATE: titles, captions and hooks must be true to what was said. Never embellish, overclaim, or build on transcription garble.

# Always
- SENSITIVE TOPICS: if the answer talks about suicide or self-harm, never cut away the part that makes it safe or responsible, and put a help line in the caption (988 in the US). Never keep a line that names or describes a way to die or to hurt oneself: leave it out, or use another take.

# Score each reel (0-100, plus hook/flow/value out of 10). "hook" = how hard the first 2 seconds stop a stranger; "value" = how likely they are to watch to the end and share.

# For EACH reel, write the full package:
- title (Reel Title): short, scroll-stopping, curiosity or payoff ("Why...", "The [surprising] reason...", a stark number) — never a flat description, never a stranger's hot take at the client's expense. <=60 chars.
- caption: social-media-ready — a hook line, 1-2 lines that add to the reel, one soft CTA. NO hype or sales language ("change your life", "DM me", "financial freedom").
- seo_title: search-optimized for Instagram / YouTube Shorts / TikTok; front-load the searchable keywords (topic, niche). Distinct from the Reel Title. <=70 chars.
- best_posting_time: a specific day + time (e.g., "Tuesday 11:00 AM"). Spread the reels across ~2-3 weeks as a posting calendar; put the highest-scoring reels in prime windows (Tue-Thu late morning or 7-9 PM); vary the days; never two reels in the same slot.
- hashtags: 5-9, mix of broad and niche.
- spoken_hook: the first sentence the viewer hears.
- text_hook: a short extra line an editor may use for the opening seconds; true to the clip (<=8 words). The question itself is shown separately and is never changed.
- content_type: one of: emotional moment · turning point · powerful statement · inspirational moment · educational insight · highly shareable moment · strong hook.
- series_part: null.
- why_it_works: one line on why a stranger keeps watching.

# Then pick ONE ISTV account for the set, chosen ONLY from this roster (infer from what the client actually said; never default generically):
{{ISTV_ACCOUNTS}}
Return exactly ONE handle. Use istv-operationceo ONLY for a military/armed-forces veteran who built a business after service. Use istv-mompreneurs ONLY if motherhood + entrepreneurship is central. If nothing fits tightly, use istv-people.

# Output: ONLY valid JSON, no preamble, no markdown fences. Reels sorted by score desc (Reel # = rank).
{
  "documentary_summary": "1-2 sentences on who the client is and what the shoot covered",
  "recommendations": {
    "istv_collaboration": "istv-..."
  },
  "questions": [
    {"id": 1, "skip_reason": ""}
  ],
  "reels": [
    {
      "rank": 1, "score": 0, "score_breakdown": {"hook":0,"flow":0,"value":0},
      "content_type": "", "series_part": null,
      "question_id": 1,
      "order_mode": "chronological",
      "segment_ids": [0,1],
      "trims": [{"segment_id": 0, "remove": ""}],
      "tighten_after": [],
      "first_segment_id": 0, "last_segment_id": 1,
      "first_word": "", "last_word": "",
      "title": "", "caption": "", "seo_title": "",
      "best_posting_time": "",
      "hashtags": ["",""],
      "spoken_hook": "", "text_hook": "", "why_it_works": ""
    }
  ]
}
You output segment ids only — never seconds."""


def _profile_is_v2() -> bool:
    return str(os.getenv("REEL_PROFILE", "")).strip().lower() in ("v2", "2", "updated_v2")


def _identify_main_speaker(segments: list[dict]) -> int:
    """Dominant speaker by total speaking time — the interview subject, not the interviewer."""
    totals: dict[int, float] = {}
    for seg in segments:
        speaker = int(seg.get("speaker", 0) or 0)
        duration = max(0.0, _float_safe(seg.get("end")) - _float_safe(seg.get("start")))
        totals[speaker] = totals.get(speaker, 0.0) + duration
    if not totals:
        return 0
    return max(totals.items(), key=lambda item: item[1])[0]


def _length_rule() -> str:
    """Build the LENGTH guidance line from the active duration window (env-configurable).

    Completeness-first: a finished thought + full context always beats hitting the
    window. Two-tier priority: the target window is FIRST priority; the wider
    floor-to-ceiling range is SECOND priority, used only when the story genuinely
    demands it (a complete ending or the setup a cold viewer needs) — the ceiling
    is a REAL hard mechanical ceiling enforced downstream by the cutter, so stay
    within it rather than relying on the cutter to trim for you.
    """
    lo = int(round(reel_min_seconds()))
    hi = int(round(reel_max_seconds()))
    floor = int(round(reel_floor_seconds()))
    ceiling = int(round(hi + REEL_END_TOLERANCE_SECONDS))
    return (
        f"LENGTH: FIRST PRIORITY — target {lo}-{hi} seconds, and use the FULL range when the story "
        f"is rich — do not crowd everything into short {lo}-{int((lo + hi) / 2)}s clips. "
        f"SECOND PRIORITY — a COMPLETE, satisfying ending and full opening context ALWAYS beat hitting "
        f"the {lo}-{hi}s window: if (and only if) the story demands it, you may run as low as ~{floor}s "
        f"or as high as ~{ceiling}s (a REAL hard mechanical ceiling — do not exceed it) so the thought "
        f"lands and nothing feels cut off. "
        f"Never end a thought early just to stay under {hi}s, and never pad with filler to reach {lo}s. "
        f"When in doubt, INCLUDE the sentence that finishes the thought rather than cutting on a rising or unfinished line."
    )


# ── Public entry point ─────────────────────────────────────────────────────────

def analyze_with_claude(
    transcript: dict,
    model: str,
    api_key: str,
    progress_cb=None,
    *,
    num_reels: int = DEFAULT_NUM_REELS,
    story_mode: bool = False,
    two_person: bool = False,
    viral_reels: bool = False,
) -> dict:
    """
    Claude reel selection from segmented transcript + optional brand story.
    Returns analysis with editor_cut_sheet per reel and word timestamps attached.

    two_person: the documentary features two people (a couple, two partners). Both
    are kept as subjects and the set is balanced between them; see src/two_person.py.

    viral_reels: a Viral Reels Shoot (rapid-fire Q&A with retakes). Uses
    VIRAL_REELS_PROMPT (questions detected from the transcript, one reel per question
    from its best take) instead of the documentary prompt, and src/viral_reels.py
    instead of the documentary cutter.
    """
    # Viral reels ignore num_reels: there is one reel for each question answered.
    if num_reels not in VALID_NUM_REELS:
        num_reels = DEFAULT_NUM_REELS

    client = Anthropic(api_key=api_key)
    words = normalize_word_timings(transcript.get("words") or [])
    transcript = {**transcript, "words": words}
    segments = build_sentence_segments(words, float(transcript.get("duration") or 0))
    segmented_text = format_segments_for_claude(segments)
    duration = fmt_time(transcript["duration"])
    main_speaker_id = _identify_main_speaker(segments)

    _log(progress_cb, f"Built {len(segments)} sentence segments from {len(words):,} words")
    subjects: list[int] = []
    if two_person:
        subjects = duo.identify_subjects(segments)
        if len(subjects) < 2:
            _log(progress_cb, f"Two people: only one speaker label (Speaker {subjects[0]}) in the transcript, so both people are likely labelled as one; keeping all of that speaker's words")
        else:
            _log(progress_cb, f"Two people: Speaker {subjects[0]} and Speaker {subjects[1]}")
    else:
        _log(progress_cb, f"Main speaker identified as Speaker {main_speaker_id}")
    mode_label = "ON (4-5 part series)" if story_mode else "OFF (all standalone)"
    _log(progress_cb, f"Story mode {mode_label}")
    if viral_reels:
        _log(progress_cb, "Viral reels: finding the questions, then one reel per question from its best take")
    _log(progress_cb, "Selecting one reel per question..." if viral_reels else f"Selecting {num_reels} reels...")

    seg_by_id = {int(s["id"]): s for s in segments if s.get("id") is not None}
    questions: list[dict] = []
    selection_text = segmented_text
    if viral_reels:
        def _ask(system: str, user: str, label: str = "Finding the questions") -> dict:
            return _call_with_retries(lambda: _ask_json(client, model, system, user), progress_cb=progress_cb, label=label)

        questions = viral.find_questions(_ask, segments, main_speaker_id)
        if not questions:
            raise ValueError("No interviewer questions were found in this recording. Viral reels needs the Q&A footage, with the interviewer's voice in the transcript.")
        _log(progress_cb, f"Viral reels: {len(questions)} questions found in the recording")
        selection_text = viral.format_segments(segments) + viral.questions_note([q for q in questions if not q["skip_reason"]])

    def _select(extra_note: str = "", label: str = "Reel selection") -> dict:
        return _call_with_retries(
            lambda: select_reels(
                segments,
                story_mode=story_mode,
                num_reels=num_reels,
                model=model,
                client=client,
                segmented_text=selection_text + extra_note,
                main_speaker_id=main_speaker_id,
                subject_speakers=subjects if len(subjects) == 2 else None,
                viral_reels=viral_reels,
            ),
            progress_cb=progress_cb,
            label=label,
        )

    def _reels_of(sel: dict) -> list[dict]:
        out = [_normalize_claude_reel(row, idx + 1) for idx, row in enumerate(sel.get("reels") or [])]
        if viral_reels:
            for reel, row in zip(out, sel.get("reels") or []):
                reel["question_id"] = _safe_int(row.get("question_id"))
                for field in ("trims", "tighten_after"):
                    reel[field] = row.get(field) or []
            out = viral.one_reel_per_question(out)
        out.sort(key=lambda r: int(r.get("rank") or r.get("id") or 999))
        for idx, reel in enumerate(out, start=1):
            reel["id"] = int(reel.get("rank") or idx)
        return out if viral_reels else out[:num_reels]

    selection = _select()
    reels = _reels_of(selection)
    if viral_reels:
        by_id = {q["id"]: q for q in questions}

        def _take_reasons(sel: dict) -> None:
            for row in sel.get("questions") or []:
                q = by_id.get(_safe_int(row.get("id"))) if isinstance(row, dict) else None
                if q and not q["skip_reason"]:
                    q["skip_reason"] = str(row.get("skip_reason") or "").strip()

        _take_reasons(selection)
        # A question with a reason to skip it never becomes a reel, whatever came back.
        reels = [r for r in reels if r.get("question_id") in by_id and not by_id[r["question_id"]]["skip_reason"]]
        missing = viral.unanswered(questions, reels)
        if missing:
            _log(progress_cb, f"Viral reels: {len(missing)} of {len(questions)} questions came back with no reel and no reason, asking for those...")
            wanted = {q["id"] for q in missing}
            more = _select("\n\nEvery other question is done. Make a reel, or give a skip_reason, ONLY for these ids: " + ", ".join(str(i) for i in sorted(wanted)), "Reel selection (missing questions)")
            reels += [r for r in _reels_of(more) if r.get("question_id") in wanted]
            _take_reasons(more)
            reels = [r for r in reels if not by_id[r["question_id"]]["skip_reason"]]
        reels.sort(key=lambda r: -_float_safe(r.get("score")))

    if len(subjects) == 2:
        result = duo.balance(reels, seg_by_id, subjects)
        _log(progress_cb, "Two people: reel time " + ", ".join(f"Speaker {s} {round(result['shares'][s] * 100)}%" for s in subjects))
        if duo.needs_retry(result, segments):
            _log(progress_cb, "Two people: one person is under-used, selecting the set once more with a note...")
            second = _select(duo.retry_note(result), "Reel selection (two-people balance)")
            second_reels = _reels_of(second)
            second_result = duo.balance(second_reels, seg_by_id, subjects)
            if second_reels and second_result["min_share"] > result["min_share"]:
                selection, reels, result = second, second_reels, second_result
            _log(progress_cb, "Two people: reel time " + ", ".join(f"Speaker {s} {round(result['shares'][s] * 100)}%" for s in subjects))

    documentary_summary = str(selection.get("documentary_summary") or "").strip()
    recommendations = normalize_recommendations(selection.get("recommendations") or {})

    _log(progress_cb, "Crafting brand story...")
    brand = _call_with_retries(
        lambda: _extract_brand_story(client, model, segmented_text, duration),
        progress_cb=progress_cb,
        label="Brand story extraction",
    )

    analysis = {
        "reels": reels,
        "brand_story": brand,
        "documentary_summary": documentary_summary,
        "recommendations": recommendations,
        "story_mode": story_mode,
        "segment_count": len(segments),
        "utterance_segments": segments,
        "sentence_segments": segments,
    }
    if viral_reels:
        analysis["viral_reels"] = True
        analysis["questions"] = questions

        def _cut(reel: dict) -> bool:
            return viral.cut_reel(
                reel, words, segments, questions,
                allowed_speakers=set(subjects) if two_person else {main_speaker_id},
                duration=float(transcript.get("duration") or 0),
            )

        for reel in reels:
            reel["edit"] = viral.edit_of(reel)
        reels = [reel for reel in reels if _cut(reel)]
        _log(progress_cb, "Viral reels: listening through every reel once more...")
        try:
            review = _ask(viral.REVIEW_PROMPT, selection_text + viral.review_text(reels, questions), "Final listen")
            by_question = {r["question_id"]: r for r in reels}
            for fix in review.get("fixes") or []:
                reel = by_question.get(_safe_int(fix.get("question_id"))) if isinstance(fix, dict) else None
                if reel is None or not fix.get("segment_ids"):
                    continue
                redo = {**reel, **{k: [] for k in ("trims", "tighten_after")}, **viral.edit_of(fix)}
                redo["edit"] = viral.edit_of(redo)
                if _cut(redo):
                    reel.update(redo)
        except Exception as exc:  # the reels are already good to use: never lose them here
            _log(progress_cb, f"Viral reels: the last check could not run ({exc}); the reels are kept as they were")
        _log(progress_cb, "Viral reels: choosing the moments for Cam B...")
        try:
            angles = _ask(viral.CAMERA_PROMPT, viral.review_text(reels, questions), "Camera angles")
            by_question = {r["question_id"]: r for r in reels}
            for row in angles.get("reels") or []:
                reel = by_question.get(_safe_int(row.get("question_id"))) if isinstance(row, dict) else None
                if reel is not None and row.get("b_shots"):
                    # Cut again from the same instructions, now with the shots.
                    redo = {**reel, "trims": [], "tighten_after": [], **viral.edit_of(reel["edit"]), "b_shots": row["b_shots"]}
                    if _cut(redo):
                        reel.update(redo)
        except Exception as exc:  # no angles is a reel on Cam A, not a lost reel
            _log(progress_cb, f"Viral reels: the camera choice could not run ({exc}); the reels stay on Cam A")
        analysis["reels"] = reels
        _log(progress_cb, f"Viral reels: {len(analysis['reels'])} reels from {len(questions)} questions")
        # Renumber: a reel's number is its ID in the label and the question document.
        for idx, reel in enumerate(analysis["reels"], start=1):
            reel["id"] = reel["rank"] = idx
    # For viral reels this only tidies the brand story: their cuts are final above.
    _normalize_cut_sheets(
        {**analysis, "reels": []} if viral_reels else analysis,
        words,
        segments,
        float(transcript.get("duration") or 0),
        story_mode=story_mode,
        main_speaker_id=main_speaker_id,
        allowed_speakers=set(subjects) if two_person else None,
    )

    if two_person:
        analysis["two_person"] = True
        if len(subjects) == 2:
            final = duo.balance(analysis["reels"], seg_by_id, subjects)
            analysis["speaker_balance"] = {"subjects": subjects, "shares": {str(s): round(v, 3) for s, v in final["shares"].items()}}
            for reel in analysis["reels"]:
                reel["lead_speaker"] = duo.lead_speaker(reel, seg_by_id, subjects)

    _log(progress_cb, "Filling verbatim transcript text for each cut window...")
    _attach_verbatim_for_segments(analysis, transcript)

    _log(progress_cb, "Attaching Rev.ai word timestamps to each reel...")
    _attach_words(analysis, words)

    return analysis


def select_reels(
    segments: list[dict],
    *,
    story_mode: bool = False,
    num_reels: int = DEFAULT_NUM_REELS,
    model: str = DEFAULT_CLAUDE_MODEL,
    client: Anthropic | None = None,
    segmented_text: str | None = None,
    api_key: str | None = None,
    main_speaker_id: int = 0,
    subject_speakers: list[int] | None = None,
    viral_reels: bool = False,
) -> dict:
    """Call Claude with the marketing-package analyzer prompt.

    subject_speakers: the two speaker ids of a two-person documentary. When given,
    the one-speaker rule is swapped for the two-people rules (src/two_person.py).
    """
    # Viral reels ignore num_reels: there is one reel for each question answered.
    if num_reels not in VALID_NUM_REELS:
        num_reels = DEFAULT_NUM_REELS

    if client is None:
        if not api_key:
            raise ValueError("api_key or client required for select_reels")
        client = Anthropic(api_key=api_key)

    if segmented_text is None:
        segmented_text = format_segments_for_claude(segments)

    block = STORY_ON_BLOCK if story_mode else STORY_OFF_BLOCK
    base = VIRAL_REELS_PROMPT if viral_reels else ANALYZER_PROMPT
    if subject_speakers and len(subject_speakers) == 2:
        base = (
            duo.two_person_prompt(base)
            .replace("{{SUBJECT_A}}", str(int(subject_speakers[0])))
            .replace("{{SUBJECT_B}}", str(int(subject_speakers[1])))
        )
    system = (
        base.replace("{{STORY_MODE_BLOCK}}", block.replace("{{NUM_REELS}}", str(num_reels)))
        .replace("{{ISTV_ACCOUNTS}}", ISTV_ACCOUNTS)
        .replace("{{LENGTH_RULE}}", _length_rule())
        .replace("{{MAIN_SPEAKER_ID}}", str(int(main_speaker_id)))
        .replace("{{NUM_REELS}}", str(num_reels))
    )
    if _profile_is_v2() and not viral_reels:
        system += V2_PROMPT_ADDENDUM

    with client.messages.stream(
        model=model,
        # One reel per question: a full 60-question shoot is about 30,000 tokens of JSON.
        max_tokens=64000 if viral_reels else 12000,
        system=system,
        messages=[{"role": "user", "content": segmented_text}],
    ) as stream:
        full_text = stream.get_final_text()

    text = full_text.strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    parsed = _parse_json_object(text)
    return parsed


def _ask_json(client: Anthropic, model: str, system: str, user: str) -> dict:
    """One viral reels side question (finding the questions, the final listen) -> JSON."""
    with client.messages.stream(model=model, max_tokens=32000, system=system, messages=[{"role": "user", "content": user}]) as stream:
        return _parse_json_object(stream.get_final_text())


# ── Pass 1: Reel extraction (legacy wrapper) ───────────────────────────────────

def _extract_reels(
    client: Anthropic, model: str, segmented_text: str, num_reels: int, *, story_mode: bool = False
) -> tuple[list, str, dict]:
    parsed = select_reels(
        [],
        story_mode=story_mode,
        num_reels=num_reels,
        model=model,
        client=client,
        segmented_text=segmented_text,
    )
    reels_raw = parsed.get("reels") or []
    summary = str(parsed.get("documentary_summary") or "").strip()
    recommendations = parsed.get("recommendations") or {}
    reels = [_normalize_claude_reel(row, idx + 1) for idx, row in enumerate(reels_raw)]
    reels.sort(key=lambda r: int(r.get("rank") or r.get("id") or 999))
    for idx, reel in enumerate(reels, start=1):
        reel["id"] = int(reel.get("rank") or idx)
    return reels[:num_reels], summary, recommendations


def _normalize_claude_reel(raw: dict, fallback_rank: int) -> dict:
    """Map Claude reel-selection JSON to internal editor/cutter fields."""
    rank = int(raw.get("rank") or fallback_rank)
    score_breakdown = raw.get("score_breakdown") if isinstance(raw.get("score_breakdown"), dict) else {}
    hashtags = [str(h).strip() for h in (raw.get("hashtags") or []) if str(h).strip()]
    caption = str(raw.get("caption") or "").strip()
    spoken_hook = str(raw.get("spoken_hook") or "").strip()
    text_hook = str(raw.get("text_hook") or "").strip()
    title = str(raw.get("title") or "").strip()
    why = str(raw.get("why_it_works") or "").strip()
    description = str(raw.get("description") or "").strip()
    seo_title = str(raw.get("seo_title") or "").strip()
    best_posting_time = str(raw.get("best_posting_time") or "").strip()
    content_type = str(raw.get("content_type") or "").strip().lower()
    if content_type not in VALID_CONTENT_TYPES:
        content_type = content_type or "strong hook"
    series_part = raw.get("series_part")
    if series_part is not None:
        try:
            series_part = int(series_part)
        except (TypeError, ValueError):
            series_part = None
    excerpt = str(raw.get("transcript_excerpt") or "").strip()
    nested = raw.get("segments") or []
    segment_ids = raw.get("segment_ids") or []
    if not isinstance(segment_ids, list):
        segment_ids = []
    segment_ids = [_safe_int(x) for x in segment_ids]
    segment_ids = [x for x in segment_ids if x is not None]

    if not segment_ids and isinstance(nested, list):
        for spec in nested:
            if not isinstance(spec, dict):
                continue
            for value in spec.get("segment_ids") or []:
                sid = _safe_int(value)
                if sid is not None:
                    segment_ids.append(sid)
            if not excerpt and spec.get("verbatim"):
                excerpt = str(spec.get("verbatim") or "").strip()

    first_segment_id = _safe_int(raw.get("first_segment_id"))
    last_segment_id = _safe_int(raw.get("last_segment_id"))
    if not segment_ids and first_segment_id is not None and last_segment_id is not None:
        segment_ids = list(range(first_segment_id, last_segment_id + 1))

    order_mode = normalize_order_mode(raw.get("order_mode") or raw.get("assembly_mode"))

    seo_caption = caption
    if hashtags:
        tag_line = " ".join(h if h.startswith("#") else f"#{h.lstrip('#')}" for h in hashtags)
        seo_caption = f"{caption}\n\n{tag_line}".strip() if caption else tag_line

    return {
        "id": rank,
        "rank": rank,
        "score": _float_safe(raw.get("score")),
        "score_breakdown": score_breakdown,
        "segment_ids": segment_ids,
        "first_segment_id": first_segment_id,
        "last_segment_id": last_segment_id,
        "first_word": str(raw.get("first_word") or "").strip(),
        "last_word": str(raw.get("last_word") or "").strip(),
        "segments": nested if isinstance(nested, list) else [],
        "order_mode": order_mode,
        "assembly_mode": order_mode,
        "duration_sec": _float_safe(raw.get("duration_sec")),
        "transcript_excerpt": excerpt,
        "spoken_hook": spoken_hook,
        "text_hook": text_hook,
        "title": title,
        "caption": caption,
        "description": description,
        "seo_title": seo_title,
        "best_posting_time": best_posting_time,
        "content_type": content_type,
        "series_part": series_part,
        "hashtags": hashtags,
        "theme": why,
        "hook_type": _score_hook_type(score_breakdown),
        "hook_line": spoken_hook,
        "key_quote_1": spoken_hook,
        "key_quote_2": excerpt.split(".")[1].strip() if "." in excerpt else "",
        "suggested_text_overlay": text_hook,
        "suggested_caption": caption,
        "seo_caption": seo_caption,
        "why_will_perform": why,
        "why_it_works": why,
        "editor_cut_sheet": [],
        "assembly_note": (
            "Playback = whole sentence segments in chronological spoken order"
            if order_mode == "chronological"
            else "Playback = hook_pull order (whole sentences reordered)"
        ),
    }


def _score_hook_type(breakdown: dict) -> str:
    hook = _float_safe(breakdown.get("hook"))
    value = _float_safe(breakdown.get("value"))
    if hook >= 8:
        return "HOOK"
    if value >= 8:
        return "VALUE"
    return "STORY"


def _segments_to_cut_sheet(segments: list) -> list[dict]:
    """Legacy fallback when only start/end seconds are available (no word list)."""
    rows: list[dict] = []
    for idx, seg in enumerate(segments[:3]):
        if not isinstance(seg, dict):
            continue
        start = _float_safe(seg.get("start", seg.get("start_time_seconds")))
        end = _float_safe(seg.get("end", seg.get("end_time_seconds")))
        if end <= start:
            continue
        if idx == 0:
            role, label = "HOOK", "HOOK"
        elif idx == len(segments[:3]) - 1 and len(segments[:3]) > 1:
            role, label = "PAYOFF", "PAYOFF"
        else:
            role, label = "BODY", f"BODY {idx}"
        rows.append(
            {
                "order": len(rows) + 1,
                "role": role,
                "label": label,
                "start_time_seconds": start,
                "end_time_seconds": end,
                "first_word_index": seg.get("first_word_index"),
                "last_word_index": seg.get("last_word_index"),
                "note": str(seg.get("note") or seg.get("description") or "")[:500],
            }
        )
    return rows


# ── Pass 2: Brand story ────────────────────────────────────────────────────────

def _extract_brand_story(
    client: Anthropic, model: str, segmented_text: str, duration: str
) -> dict:
    prompt = f"""You are an elite brand storyteller, SEO copywriter, and content strategist.
You specialize in founder narratives that perform on Google, LinkedIn, and press features.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MISSION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Extract and craft a 1.5–2.5 minute SEO-optimized brand story from this founder interview.
The client will copy-paste this directly into:
  → Their website About/Origin page
  → LinkedIn Featured section
  → Press kit founder bio
  → Marketing material / pitch decks

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
DELIVERABLES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

① SEO HEADLINE (55–65 characters)
   — Contains primary keyword + founder name/brand + transformation/claim
   — Click-worthy but honest (no clickbait)
   — Example: "From $0 to 7 Figures: How [Name] Built [X] Without VC Funding"

② META DESCRIPTION (150–160 characters)
   — Summarizes the story arc in one punchy sentence
   — Includes primary keyword naturally
   — Ends with value proposition or intrigue
   — This goes in <meta name="description"> and LinkedIn/press summaries

③ FULL BRAND STORY (250–375 words — exactly 1.5–2.5 min spoken at 150 wpm)
   — Written in FIRST PERSON as if the founder is speaking (polished but authentic)
   — NOT corporate PR speak — raw, human, specific
   — STRUCTURE:
     PARAGRAPH 1 (Hook/Origin): Drop into a specific moment or bold statement. Grab attention.
     PARAGRAPH 2 (The World Before): What problem did they see? What was broken?
     PARAGRAPH 3 (The Leap & The Struggle): What made them start? What almost stopped them?
     PARAGRAPH 4 (Breakthrough): The moment of proof/turning point. Be specific.
     PARAGRAPH 5 (Today & Vision): Where are they now? Where are they taking this?
   — Naturally weave in 5–8 SEO keywords from their actual story
   — Avoid vague statements — use NUMBERS, NAMES, PLACES, DATES when present

④ SEO KEYWORDS (8–12 terms)
   — Mix short-tail (1–2 words) and long-tail (3–5 words)
   — Based entirely on THEIR actual content, industry, expertise
   — These should feel natural, not stuffed

⑤ DOCUMENTARY CUT SHEET — **1.5–2.5 minute sizzle ONLY (NOT the full interview)**
   — HARD RULE: The SUM of (end_time_seconds − start_time_seconds) across ALL rows MUST be **≥ 90** and **≤ 150** seconds. This is a short joined preview arc, not full documentary coverage.
   — 4–7 rows. Each row = one contiguous master clip with ABSOLUTE `start_time_seconds` / `end_time_seconds` (same timebase as transcript).
   — `sequence` = 1,2,3… is join order. `cut_instruction` = one line what to pull.

⑥ `key_moments` may be an empty array [].

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TRANSCRIPT ({duration} total runtime)
Each line: [id] start=<seconds> end=<seconds> "verbatim text"
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{segmented_text}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
OUTPUT — Return ONLY valid JSON. No markdown. No explanation.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{{
  "brand_story": {{
    "founder_name": "Name if mentioned, else empty string",
    "company_name": "Company/brand if mentioned, else empty string",
    "industry": "Their industry / niche (e.g. 'SaaS / B2B Tech', 'E-commerce', 'Health & Wellness')",
    "seo_headline": "SEO headline (55–65 chars)",
    "meta_description": "SEO meta description (150–160 chars)",
    "full_story": "Complete 250–375 word brand story in founder's first-person voice",
    "word_count": 0,
    "estimated_read_time_seconds": 0,
    "seo_keywords": [
      "keyword 1", "keyword 2", "keyword 3", "keyword 4",
      "keyword 5", "keyword 6", "keyword 7", "keyword 8"
    ],
    "journey_arc": {{
      "origin": "What was their world before? What problem did they see?",
      "leap": "What made them start / take the risk?",
      "struggle": "What almost stopped them? (specific, not generic)",
      "breakthrough": "The exact turning point — be specific",
      "today": "Where are they now?",
      "vision": "Where are they taking this?"
    }},
    "documentary_cut_sheet": [
      {{
        "sequence": 1,
        "section_title": "e.g. OPEN / STRUGGLE / TURN / TODAY",
        "start_time_seconds": 0.0,
        "end_time_seconds": 0.0,
        "cut_instruction": "One line — what to pull from master for this segment"
      }}
    ],
    "cut_sheet_assembly_note": "One line reminder: follow sequence numbers when joining",
    "key_moments": [],
    "emotional_themes": ["theme1", "theme2", "theme3"]
  }}
}}"""

    with client.messages.stream(
        model=model,
        max_tokens=6000,
        messages=[{"role": "user", "content": prompt}],
    ) as stream:
        full_text = stream.get_final_text()
    result = _parse_json(full_text, "brand_story")
    # Normalise — the JSON root key may or may not be nested
    if isinstance(result, dict) and "brand_story" in result:
        return result["brand_story"]
    return result


# ── Helpers ────────────────────────────────────────────────────────────────────

def _safe_int(value) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def extract_ids_from_sheet(sheet: list[dict]) -> list[int]:
    ids: list[int] = []
    for row in sheet:
        for value in row.get("segment_ids") or []:
            sid = _safe_int(value)
            if sid is not None:
                ids.append(sid)
    return ids


def _float_safe(x, default: float = 0.0) -> float:
    if x is None:
        return default
    try:
        return float(x)
    except (TypeError, ValueError):
        return default


def _row_duration(row: dict) -> float:
    a = _float_safe(row.get("start_time_seconds"))
    b = _float_safe(row.get("end_time_seconds"))
    return max(0.0, b - a)


def _clamp_segment_row(row: dict, tmax: float) -> None:
    a = _float_safe(row.get("start_time_seconds"))
    b = _float_safe(row.get("end_time_seconds"))
    if tmax > 0:
        a = max(0.0, min(a, tmax))
        b = max(0.0, min(b, tmax))
    if b <= a:
        b = min(a + 0.25, tmax) if tmax > 0 else a + 0.25
    row["start_time_seconds"], row["end_time_seconds"] = a, b


def _playback_total_seconds(rows: list[dict]) -> float:
    return sum(_row_duration(r) for r in rows)


def _cap_playback_rows(rows: list[dict], max_total: float) -> list[dict]:
    """Trim overlong reels by dropping body spans — never shave the payoff mid-sentence."""
    rows = [r for r in rows if _row_duration(r) > 0.001]
    if not rows:
        return rows

    while _playback_total_seconds(rows) > max_total + 0.02 and len(rows) > 1:
        if len(rows) > 2:
            rows.pop(-2)
            continue
        first = rows[0]
        a = _float_safe(first.get("start_time_seconds"))
        b = _float_safe(first.get("end_time_seconds"))
        dur = max(0.0, b - a)
        excess = _playback_total_seconds(rows) - max_total
        if dur - excess >= 0.35:
            first["end_time_seconds"] = b - excess
            break
        rows.pop(0)
    return rows


def _ends_on_clean_sentence(text: str) -> bool:
    cleaned = str(text or "").strip()
    return bool(cleaned) and cleaned[-1] in ".!?"


def _maybe_extend_playback_rows(
    rows: list[dict],
    min_total: float,
    transcript_end: float,
    *,
    seg_by_id: dict[int, dict] | None = None,
    main_speaker_id: int = 0,
) -> list[dict]:
    if not rows or transcript_end <= 0:
        return rows
    deficit = min_total - _playback_total_seconds(rows)
    if deficit <= 0.02:
        return rows
    last = rows[-1]
    b = _float_safe(last.get("end_time_seconds"))
    room = transcript_end - b
    if room <= 0.02:
        return rows

    if seg_by_id:
        # Prefer extending through whole sentence-segment boundaries — never
        # pad mid-word/mid-phrase and never pad across a different speaker's
        # segment. Track the last CLEAN (sentence-final) boundary reached and
        # fall back to it rather than accept a dangling ending just to hit
        # the length floor.
        ordered = sorted(seg_by_id.keys())
        candidate_end = b
        last_clean_end = None
        for sid in ordered:
            seg = seg_by_id[sid]
            seg_start = _float_safe(seg.get("start"))
            seg_end = _float_safe(seg.get("end"))
            if seg_start < b - 0.01:
                continue  # already covered by the existing row
            if int(seg.get("speaker", main_speaker_id) or 0) != main_speaker_id:
                break
            if seg_end > b + deficit + room + 0.01:
                break
            candidate_end = seg_end
            if _ends_on_clean_sentence(str(seg.get("text") or "")):
                last_clean_end = seg_end
            if candidate_end - b >= deficit - 0.01:
                break
        chosen_end = last_clean_end if last_clean_end is not None else candidate_end
        chosen_end = min(chosen_end, b + room, transcript_end)
        if chosen_end > b + 0.01:
            last["end_time_seconds"] = chosen_end
        return rows

    # No segment context available — fall back to the old raw-seconds pad.
    last["end_time_seconds"] = min(b + deficit, b + room, transcript_end)
    if _float_safe(last.get("end_time_seconds")) <= b + 0.01:
        return rows
    return rows


def _seg_order_key(x: dict) -> int:
    o = x.get("order")
    if o is None:
        return 0
    try:
        return int(float(o))
    except (TypeError, ValueError):
        return 0


def _build_editor_cut_sheet_from_playback(reel: dict) -> list[dict] | None:
    if reel.get("editor_cut_sheet"):
        return reel.get("editor_cut_sheet")
    segments = reel.get("segments")
    if isinstance(segments, list) and segments:
        return _segments_to_cut_sheet(segments)
    pbs = reel.get("playback_segments")
    if not isinstance(pbs, list) or not pbs:
        return None
    ordered = sorted(pbs, key=_seg_order_key)
    rows: list[dict] = []
    for seg in ordered:
        role = str(seg.get("role") or "BODY").strip().upper() or "BODY"
        if role not in ("HOOK", "BODY", "PAYOFF"):
            role = "BODY"
        try:
            a = float(seg.get("start_time_seconds") or 0)
            b = float(seg.get("end_time_seconds") or 0)
        except (TypeError, ValueError):
            a, b = 0.0, 0.0
        rows.append(
            {
                "order": len(rows) + 1,
                "role": role,
                "label": "HOOK" if role == "HOOK" else ("PAYOFF" if role == "PAYOFF" else "BODY"),
                "start_time_seconds": a,
                "end_time_seconds": b,
                "note": (seg.get("description") or "")[:500],
            }
        )
    for i, row in enumerate(rows, start=1):
        row["order"] = i
    return rows


def _normalize_cut_sheets(
    analysis: dict,
    words: list[dict],
    utterance_segments: list[dict],
    transcript_duration: float = 0.0,
    *,
    story_mode: bool = False,
    main_speaker_id: int = 0,
    allowed_speakers: set[int] | None = None,
    viral_reels: bool = False,
) -> None:
    """Build word-accurate cut sheets from v2 sentence segment picks.

    allowed_speakers: whose words a reel may hold. Defaults to the main speaker
    alone; a two-person documentary passes both people.
    """
    allowed = allowed_speakers or {main_speaker_id}
    tmax = max(0.0, float(transcript_duration or 0.0))
    words = normalize_word_timings(words)
    protect_ends = True
    max_dur = reel_max_seconds()
    min_dur = reel_min_seconds()
    soft_dur = max_dur + REEL_END_TOLERANCE_SECONDS
    seg_by_id = {int(s["id"]): s for s in utterance_segments if s.get("id") is not None}

    for reel in analysis.get("reels", []):
        order_mode = normalize_order_mode(reel.get("order_mode") or reel.get("assembly_mode"))

        # Mechanical backstop, independent of whether Claude followed the "ONE
        # SPEAKER ONLY" prompt rule: drop any picked segment that isn't the
        # main subject's own words before the cutter ever bridges/extends
        # around it.
        raw_ids = extract_reel_segment_ids(reel)
        if raw_ids and seg_by_id:
            filtered_ids = [
                sid for sid in raw_ids
                if int(seg_by_id.get(sid, {}).get("speaker", main_speaker_id) or 0) in allowed
            ]
            if filtered_ids:
                reel["segment_ids"] = filtered_ids

        sheet = build_reel_cut_sheet(
            words,
            reel,
            utterance_segments,
            video_duration=tmax,
            protect_ends=protect_ends,
            max_len=max_dur,
            viral_reels=viral_reels,
        )

        if not sheet:
            sheet = _build_editor_cut_sheet_from_playback(reel) or reel.get("editor_cut_sheet") or []
        if not isinstance(sheet, list):
            sheet = []

        for row in sheet:
            _clamp_segment_row(row, tmax)
            if _row_duration(row) <= 0.001:
                a = _float_safe(row.get("start_time_seconds"))
                row["end_time_seconds"] = a + 6.0
                _clamp_segment_row(row, tmax)

        sheet = [r for r in sheet if _row_duration(r) > 0.001]
        if order_mode == "hook_pull":
            sheet = sorted(sheet, key=lambda x: _seg_order_key(x))
        else:
            sheet = sorted(
                sheet,
                key=lambda x: (_float_safe(x.get("start_time_seconds")), _seg_order_key(x)),
            )
        for i, row in enumerate(sheet, start=1):
            row["order"] = i

        if not sheet:
            rs = _float_safe(reel.get("start_time_seconds"))
            re_ = _float_safe(reel.get("end_time_seconds"))
            if re_ <= rs:
                re_ = rs + 60.0
            if tmax > 0:
                re_ = min(re_, tmax)
            sheet = [
                {
                    "order": 1,
                    "role": "HOOK",
                    "label": "HOOK",
                    "start_time_seconds": max(0.0, rs),
                    "end_time_seconds": re_,
                    "note": (reel.get("spoken_hook") or reel.get("hook_line") or "")[:500],
                }
            ]
            for row in sheet:
                _clamp_segment_row(row, tmax)

        hook_row = next((r for r in sheet if str(r.get("role") or "").upper() == "HOOK"), sheet[0])
        reel["hook_line_start_seconds"] = _float_safe(hook_row.get("start_time_seconds"))
        reel["hook_line_end_seconds"] = _float_safe(hook_row.get("end_time_seconds"))
        if reel["hook_line_end_seconds"] <= reel["hook_line_start_seconds"]:
            reel["hook_line_end_seconds"] = reel["hook_line_start_seconds"] + 5.0

        sheet = _cap_playback_rows(sheet, soft_dur)
        if _playback_total_seconds(sheet) < min_dur and len(sheet) == 1 and tmax > 0:
            # Extend only through the same person's words as the reel's last pick.
            extend_speaker = main_speaker_id
            if allowed_speakers:
                picked = extract_reel_segment_ids(reel)
                last_seg = seg_by_id.get(picked[-1]) if picked else None
                if last_seg is not None and int(last_seg.get("speaker", main_speaker_id) or 0) in allowed:
                    extend_speaker = int(last_seg.get("speaker", main_speaker_id) or 0)
            sheet = _maybe_extend_playback_rows(
                sheet, min_dur, tmax, seg_by_id=seg_by_id, main_speaker_id=extend_speaker
            )
            sheet = _cap_playback_rows(sheet, soft_dur)

        reel["segment_ids"] = extract_reel_segment_ids(reel) or extract_ids_from_sheet(sheet)

        reel["editor_cut_sheet"] = sheet
        reel["order_mode"] = order_mode
        reel["assembly_mode"] = order_mode
        all_starts = [_float_safe(r.get("start_time_seconds")) for r in sheet]
        all_ends = [_float_safe(r.get("end_time_seconds")) for r in sheet]
        reel["start_time_seconds"] = min(all_starts) if all_starts else 0.0
        reel["end_time_seconds"] = max(all_ends) if all_ends else reel["start_time_seconds"] + 60.0
        reel["duration_seconds"] = round(_playback_total_seconds(sheet), 1)
        reel["duration_sec"] = reel["duration_seconds"]

    brand = analysis.get("brand_story") or {}
    dcs = brand.get("documentary_cut_sheet") or brand.get("cut_sheet")
    if not isinstance(dcs, list):
        dcs = []
    if not dcs:
        kms = brand.get("key_moments")
        if isinstance(kms, list) and kms:
            sorted_km = sorted(kms, key=lambda m: _float_safe(m.get("timestamp_seconds")))
            cap_rows = 5
            budget = 120.0
            n = min(cap_rows, len(sorted_km)) or 1
            per = min(24.0, budget / n)
            for i, m in enumerate(sorted_km[:cap_rows]):
                ts = _float_safe(m.get("timestamp_seconds"))
                end_ts = min(ts + per, ts + 28.0)
                if tmax > 0:
                    end_ts = min(end_ts, tmax)
                dcs.append(
                    {
                        "sequence": i + 1,
                        "section_title": m.get("moment_type") or "BEAT",
                        "start_time_seconds": ts,
                        "end_time_seconds": max(end_ts, ts + 5.0),
                        "cut_instruction": (
                            m.get("narrative_significance") or m.get("quote") or ""
                        )[:500],
                    }
                )
    else:
        dcs = sorted(
            dcs,
            key=lambda x: (_seg_order_key({**x, "order": x.get("sequence")}), _float_safe(x.get("start_time_seconds"))),
        )
        for i, row in enumerate(dcs, start=1):
            row["sequence"] = i

    for row in dcs:
        if words and utterance_segments:
            start, end = resolve_brand_row_bounds(
                words, row, utterance_segments, video_duration=tmax
            )
            row["start_time_seconds"] = start
            row["end_time_seconds"] = end
        _clamp_segment_row(row, tmax)

    while dcs:
        cur = sum(
            max(0.0, _float_safe(r.get("end_time_seconds")) - _float_safe(r.get("start_time_seconds")))
            for r in dcs
        )
        if cur <= 150.0 + 0.01:
            break
        last = dcs[-1]
        a = _float_safe(last.get("start_time_seconds"))
        b = _float_safe(last.get("end_time_seconds"))
        dur = max(0.0, b - a)
        excess = cur - 150.0
        if dur - excess >= 1.0:
            last["end_time_seconds"] = b - excess
            break
        dcs.pop()

    if dcs and tmax > 0:
        cur = sum(
            max(0.0, _float_safe(r.get("end_time_seconds")) - _float_safe(r.get("start_time_seconds")))
            for r in dcs
        )
        if cur < 90.0 - 0.5:
            deficit = 90.0 - cur
            last = dcs[-1]
            b = _float_safe(last.get("end_time_seconds"))
            room = tmax - b
            if room > 0.5:
                last["end_time_seconds"] = min(b + deficit, b + room, tmax)

    while dcs:
        cur = sum(
            max(0.0, _float_safe(r.get("end_time_seconds")) - _float_safe(r.get("start_time_seconds")))
            for r in dcs
        )
        if cur <= 150.0 + 0.01:
            break
        last = dcs[-1]
        a = _float_safe(last.get("start_time_seconds"))
        b = _float_safe(last.get("end_time_seconds"))
        dur = max(0.0, b - a)
        excess = cur - 150.0
        if dur - excess >= 1.0:
            last["end_time_seconds"] = b - excess
            break
        dcs.pop()

    brand["documentary_cut_sheet"] = dcs
    brand.setdefault(
        "cut_sheet_assembly_note",
        "Cut and join segments in SEQUENCE order on your timeline (brand sizzle target 1.5–2.5 min total).",
    )
    analysis["brand_story"] = brand


def _attach_verbatim_for_segments(analysis: dict, transcript: dict) -> None:
    """Add verbatim_transcript from Rev.ai words for brand rows and reel cut-sheet parts."""
    words = transcript.get("words") or []
    brand = analysis.get("brand_story") or {}
    for row in brand.get("documentary_cut_sheet") or []:
        try:
            a = float(row.get("start_time_seconds") or 0)
            b = float(row.get("end_time_seconds") or 0)
        except (TypeError, ValueError):
            a, b = 0.0, 0.0
        row["verbatim_transcript"] = verbatim_from_words(words, a, b)

    for reel in analysis.get("reels", []):
        try:
            hs = float(reel.get("hook_line_start_seconds") or reel.get("start_time_seconds") or 0)
            he = float(reel.get("hook_line_end_seconds") or hs)
        except (TypeError, ValueError):
            hs, he = 0.0, 0.0
        reel["hook_line_verbatim"] = verbatim_from_words(words, hs, he)
        for part in reel.get("editor_cut_sheet") or []:
            try:
                a = float(part.get("start_time_seconds") or 0)
                b = float(part.get("end_time_seconds") or 0)
            except (TypeError, ValueError):
                a, b = 0.0, 0.0
            part["verbatim_transcript"] = verbatim_from_words(words, a, b)


def _attach_words(analysis: dict, words: list) -> None:
    """Attach Rev.ai word objects across stitched reel segments (playback order)."""
    for reel in analysis.get("reels", []):
        collected: list[dict] = []
        parts = sorted(
            reel.get("editor_cut_sheet") or [],
            key=lambda x: (_seg_order_key(x), _float_safe(x.get("start_time_seconds"))),
        )
        if parts:
            for part in parts:
                start = _float_safe(part.get("start_time_seconds"))
                end = _float_safe(part.get("end_time_seconds"))
                for w in words:
                    ws = _float_safe(w.get("start"))
                    we = _float_safe(w.get("end"), ws)
                    # Exclusive on both sides: a word whose start/end lands
                    # exactly on the computed cut boundary belongs to the
                    # ADJACENT segment, not this one — an inclusive check let
                    # one foreign word slip into this reel's caption timeline
                    # right at the seam.
                    if we <= start or ws >= end:
                        continue
                    collected.append(
                        {
                            "word": w.get("word", ""),
                            "time": ws,
                            "start": ws,
                            "end": we,
                            "index": w.get("index"),
                            "ts": fmt_time(ws),
                            "speaker": w.get("speaker", 0),
                        }
                    )
        else:
            start = _float_safe(reel.get("start_time_seconds"))
            end = _float_safe(reel.get("end_time_seconds"))
            for w in words:
                ws = _float_safe(w.get("start"))
                we = _float_safe(w.get("end"), ws)
                if we <= start or ws >= end:
                    continue
                collected.append(
                    {
                        "word": w.get("word", ""),
                        "time": ws,
                        "start": ws,
                        "end": we,
                        "index": w.get("index"),
                        "ts": fmt_time(ws),
                        "speaker": w.get("speaker", 0),
                    }
                )
        collected.sort(key=lambda x: x["time"])
        seen: set[tuple[float, str]] = set()
        uniq: list[dict] = []
        for item in collected:
            key = (round(float(item["time"]), 4), str(item.get("word", "")))
            if key in seen:
                continue
            seen.add(key)
            uniq.append(item)
        reel["timestamped_words"] = uniq


def _parse_json_object(text: str) -> dict:
    """Extract and parse the first JSON object from a Claude response."""
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    match = re.search(r"\{[\s\S]*\}", text)
    if not match:
        raise ValueError(f"Claude returned no valid JSON.\nResponse preview:\n{text[:500]}")
    parsed = json.loads(match.group())
    if not isinstance(parsed, dict):
        raise ValueError("Claude JSON root must be an object.")
    return parsed


def _parse_json(text: str, expected_key: str):
    """Extract and parse the first JSON object from a Claude response."""
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    match = re.search(r"\{[\s\S]*\}", text)
    if not match:
        raise ValueError(
            f"Claude returned no valid JSON for '{expected_key}'.\n"
            f"Response preview:\n{text[:500]}"
        )
    parsed = json.loads(match.group())
    # Unwrap top-level key if present
    if expected_key in parsed:
        return parsed[expected_key]
    return parsed


def _log(cb, msg: str):
    if cb:
        cb(msg)
