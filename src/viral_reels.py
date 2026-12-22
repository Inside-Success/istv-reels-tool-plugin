"""Viral reels: turn Claude's picks from a Viral Reels Shoot into the exact cuts.

Used ONLY when a request asks for viral_reels (the panel's "Viral reels" button).
The documentary path never imports a rule from here.

What is different from the documentary cutter (src/cutter.py):
- The answer decides the length. Nothing is trimmed to a target and nothing is
  added to reach one.
- The questions come from the recording. Claude points at the interviewer's words and
  the text is copied from the transcript here, so a question is never reworded or
  made up. A reel stays inside ONE question: a pick from another is dropped.
- Cuts are made on words, so a filler opening ("Okay, so..."), a false start or a
  flub in the middle of a sentence can go without losing the sentence.
- There is no rule that removes every pause or every "um". Both are kept unless
  Claude marked that one, for a reason, after reading the lines around it.
"""
from __future__ import annotations

import json
import re

from src.cutter import (
    LEAD_PAD_SECONDS,
    NEXT_WORD_GUARD_SEC,
    TAIL_PAD_SECONDS,
    _dedupe_repeated_segments,
    extract_reel_segment_ids,
    normalize_order_mode,
)

KEPT_PAUSE_SECONDS = 0.4  # what is left of a silence that was marked to be tightened
SHOWN_PAUSE_SECONDS = 0.6  # silences this long are shown to Claude
LONG_PAUSE_SECONDS = 2.5  # kept if not marked, but pointed out to the editor
MANY_JOINS = 4
JOIN_TAIL_SECONDS = 0.15  # breath kept after a piece that is followed by another
FALLBACK_GAP_SECONDS = 90.0  # used only when the picks cannot be tied to a question
LONG_REEL_SECONDS = 120.0  # not trimmed, only flagged for the editor
MIN_WORDS_LEFT = 4

# Words that say nothing at the very start of a reel.
_OPENERS = {"okay", "ok", "so", "um", "uh", "umm", "uhh", "erm", "well", "yeah", "and", "but", "basically"}
_OPENERS_WITH_COMMA = {"right", "like", "alright"}
# "So many people..." is a real sentence, not a filler opening.
_SO_KEEPS = {"many", "much", "far", "few", "long", "often", "little", "what"}
_UMS = {"um", "uh", "umm", "uhh", "erm", "hmm"}
_TAIL_FILLERS = {"okay", "ok", "um", "uh", "umm", "uhh", "and", "so", "but"}

_CRISIS_RE = re.compile(
    r"\b(suicid\w*|kill(?:s|ed|ing)? (?:my|your|him|her|them)sel(?:f|ves)|tak(?:e|es|ing) (?:my|your|his|her|their) (?:own )?li(?:fe|ves)"
    r"|self[- ]harm\w*|want(?:s|ed)? to die|(?:wants|trying) to (?:kill me|get you to die))\b",
    re.I,
)
_HELPLINE_RE = re.compile(r"\b(988|crisis line|help ?line|hotline)\b", re.I)


def _f(value, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _i(value) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _norm(token) -> str:
    return re.sub(r"[^a-z0-9']+", "", str(token or "").lower().replace("\u2019", "'")).strip("'")


# ── the questions, in the interviewer's own words ────────────────────────────

QUESTIONS_PROMPT = """You are logging a Viral Reels Shoot: a rapid-fire Q&A where an interviewer asks a client a list of questions. The footage is RAW. Your only job is to list EVERY question that was asked and where the client answers it. You are not choosing clips.

# Input
[id] start=<sec> end=<sec> speaker=<n> "one sentence, verbatim" pause_after=<seconds of silence, when there is one>
The client is Speaker {{MAIN_SPEAKER_ID}}. Speaker labels can be wrong: if a line is clearly the interviewer asking, treat it as a question whatever its label.

# What counts as a question
- Anything the interviewer asks or reads out for the client to answer: a full question, a header ("The problem with fine"), a statement to respond to ("Depression can look busy"), or a FOLLOW-UP ("How far do you push?", "What did that look like for you?"). Every follow-up that asks something new is its OWN question. These are the ones most often missed: go through the interviewer's lines one by one, from the first to the last.
- The list is often gone through TWICE: first as a conversation, then again with the client asked to say the header and answer it cleanly. The same question asked again is ONE question with two takes, not two questions.
- Not a question: instructions about the take ("repeat that", "just say it as a header"), small talk, scheduling, camera and sound talk, "okay, perfect".
- Never make a question out of the client's answer. If the client moves on to a new subject by themselves, that is still the answer to the last question asked.

# For each question
- "id": 1, 2, 3... in the order first asked.
- "question_segment_ids": the segments where the interviewer asks it, every time it is asked.
- "question_quote": what was asked, COPIED word for word from those segments: one unbroken run of words. Take the clearest single asking. Do not reword, tidy, translate, summarize or add anything. You may only leave out "um" and "uh".
- "short_quote": the shortest unbroken run of words, also copied from those segments, that says what the question is, ideally the header the interviewer used ("The problem with fine", "Should I ask again"). At most 45 characters where the words allow it.
- "takes": every attempt at answering it: {"first_segment_id", "last_segment_id"} of the client's answer, from the first to the last thing said for it. Stop before the next question.
- "skip_reason": "" when there is a usable answer. Otherwise why there is none, in plain words: never answered, refused, every take breaks off, or the client asked for it not to be used.

# Output: ONLY valid JSON
{"questions": [{"id": 1, "question_segment_ids": [0], "question_quote": "", "short_quote": "", "takes": [{"first_segment_id": 1, "last_segment_id": 2}], "skip_reason": ""}]}"""


def format_segments(segments: list[dict]) -> str:
    """The transcript as viral reels need it: with the silences written in."""
    lines = []
    for k, seg in enumerate(segments):
        text = str(seg.get("text") or "").replace('"', "'")
        gap = _f(segments[k + 1]["start"]) - _f(seg["end"]) if k + 1 < len(segments) else 0.0
        pause = f" pause_after={gap:.1f}" if gap >= SHOWN_PAUSE_SECONDS else ""
        lines.append(f'[{seg["id"]}] start={_f(seg["start"]):.2f} end={_f(seg["end"]):.2f} speaker={int(seg.get("speaker", 0) or 0)} "{text}"{pause}')
    return "\n".join(lines)


def spoken_quote(quote, segment_ids: list[int], seg_by_id: dict[int, dict]) -> str:
    """The quote as it stands in the transcript, or "" when nobody said it there."""
    want = [t for t in (_norm(x) for x in str(quote or "").split()) if t and t not in _UMS]
    if not want:
        return ""
    said: list[str] = []
    for sid in sorted(segment_ids):
        said += [t for t in str(seg_by_id[sid].get("text") or "").split() if _norm(t) and _norm(t) not in _UMS]
    keys = [_norm(t) for t in said]
    for k in range(len(keys) - len(want) + 1):
        if keys[k:k + len(want)] == want:
            return " ".join(said[k:k + len(want)]).strip(" ,;:-")
    return ""


def normalize_questions(raw, seg_by_id: dict[int, dict]) -> list[dict]:
    """[{id, question, short, segment_ids, takes: [(first, last)], skip_reason}].

    The text is always the interviewer's: a quote that is not in the transcript is
    replaced by the words of the segments it points at, and a question that points
    at nothing said in the recording is dropped.
    """
    out: list[dict] = []
    seen: set[int] = set()
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        qid = _i(row.get("id"))
        asked = [i for i in (_i(x) for x in row.get("question_segment_ids") or []) if i in seg_by_id]
        if qid is None or qid in seen or not asked:
            continue
        takes = []
        for take in row.get("takes") or []:
            if not isinstance(take, dict):
                continue
            a, b = _i(take.get("first_segment_id")), _i(take.get("last_segment_id"))
            if a is not None and b is not None:
                takes.append((min(a, b), max(a, b)))
        question = spoken_quote(row.get("question_quote"), asked, seg_by_id) or str(seg_by_id[asked[0]].get("text") or "").strip()
        seen.add(qid)
        out.append({
            "id": qid,
            "question": question,
            "short": spoken_quote(row.get("short_quote"), asked, seg_by_id) or question,
            "segment_ids": asked,
            "takes": takes,
            "skip_reason": str(row.get("skip_reason") or "").strip(),
        })
    return out


def find_questions(ask, segments: list[dict], main_speaker_id: int) -> list[dict]:
    """List every question asked. `ask(system, user)` returns Claude's parsed JSON.

    A first pass tends to miss follow-ups, so any interviewer line it left
    unexplained is put to Claude once more.
    """
    seg_by_id = {int(s["id"]): s for s in segments}
    system = QUESTIONS_PROMPT.replace("{{MAIN_SPEAKER_ID}}", str(int(main_speaker_id)))
    text = format_segments(segments)
    questions = normalize_questions(ask(system, text).get("questions"), seg_by_id)

    used = {i for q in questions for i in q["segment_ids"]}
    left = [
        s for s in segments
        if int(s.get("speaker", 0) or 0) != main_speaker_id and int(s["id"]) not in used and len(str(s.get("text") or "").split()) >= 4
    ]
    if left:
        have = "\n".join(f'{q["id"]}. "{q["question"]}"' for q in questions)
        lines = "\n".join(f'[{s["id"]}] "{s["text"]}"' for s in left)
        note = (
            f"\n\nALREADY LISTED:\n{have}\n\nINTERVIEWER LINES NOT USED BY ANY QUESTION YET:\n{lines}\n"
            "Return ONLY questions that were missed, usually follow-ups, in the same format. If these lines ask nothing new, return an empty list."
        )
        next_id = max([q["id"] for q in questions], default=0) + 1
        for q in normalize_questions(ask(system, text + note).get("questions"), seg_by_id):
            if not set(q["segment_ids"]) & used:
                questions.append({**q, "id": next_id})
                used |= set(q["segment_ids"])
                next_id += 1
    return questions


def questions_note(questions: list[dict]) -> str:
    """Added to the transcript: the fixed list the reels are made from."""
    lines = [
        f'id={q["id"]} asked: "{q["question"]}" | answers: ' + (", ".join(f"[{a}]-[{b}]" for a, b in q["takes"]) or "find them")
        for q in questions
    ]
    return "\n\nTHE QUESTIONS (make one reel for each):\n" + "\n".join(lines)


def unanswered(questions: list[dict], reels: list[dict]) -> list[dict]:
    """Questions that came back with neither a reel nor a reason for having none."""
    have = {r.get("question_id") for r in reels}
    return [q for q in questions if q["id"] not in have and not q["skip_reason"]]


def one_reel_per_question(reels: list[dict]) -> list[dict]:
    """Keep the best-scored reel of each question. Reels with no question id all stay."""
    best: dict[int, dict] = {}
    for reel in reels:
        qid = reel.get("question_id")
        if qid is not None and (qid not in best or _f(reel.get("score")) > _f(best[qid].get("score"))):
            best[qid] = reel
    return [r for r in reels if r.get("question_id") is None or best[r["question_id"]] is r]


def same_answer_ids(ids: list[int], reel: dict, questions: list[dict], seg_by_id: dict[int, dict]) -> tuple[list[int], int]:
    """Drop picks that belong to another question. Returns (kept ids, how many were dropped)."""
    question = next((q for q in questions if q["id"] == reel.get("question_id")), None)
    if question and question["takes"]:
        kept = [i for i in ids if any(a <= i <= b for a, b in question["takes"])]
        if kept:
            return kept, len(ids) - len(kept)
    # No usable question map: keep the largest group of picks that sit close together.
    groups: list[list[int]] = []
    for sid in sorted(set(ids)):
        if groups and _f(seg_by_id[sid]["start"]) - _f(seg_by_id[groups[-1][-1]]["end"]) <= FALLBACK_GAP_SECONDS:
            groups[-1].append(sid)
        else:
            groups.append([sid])
    if len(groups) < 2:
        return ids, 0
    main = set(max(groups, key=lambda g: sum(_f(seg_by_id[s]["end"]) - _f(seg_by_id[s]["start"]) for s in g)))
    kept = [i for i in ids if i in main]
    return kept, len(ids) - len(kept)


# ── word-level cleaning ───────────────────────────────────────────────────────

def _apply_trims(kept: list[dict], trims, seg_id_of: dict[int, int]) -> list[dict]:
    """Remove the exact phrases Claude marked. A phrase that is not found, or that
    would empty its sentence, is ignored: a bad instruction must not eat the answer."""
    for trim in trims if isinstance(trims, list) else []:
        if not isinstance(trim, dict):
            continue
        sid = _i(trim.get("segment_id"))
        phrase = [t for t in (_norm(x) for x in str(trim.get("remove") or "").split()) if t]
        at = [k for k, w in enumerate(kept) if seg_id_of.get(w["_wi"]) == sid]
        if not phrase or len(phrase) >= len(at):
            continue
        if all(t in _UMS for t in phrase):
            continue  # cutting an "um" out of a sentence shows as a jump: worse than the "um"
        for k in range(len(at) - len(phrase) + 1):
            if [_norm(kept[p]["word"]) for p in at[k:k + len(phrase)]] == phrase:
                drop = set(at[k:k + len(phrase)])
                kept = [w for p, w in enumerate(kept) if p not in drop]
                break
    return kept


def _trim_opening(kept: list[dict]) -> list[dict]:
    while len(kept) > MIN_WORDS_LEFT:
        raw = str(kept[0].get("word") or "")
        word, nxt = _norm(raw), _norm(kept[1].get("word"))
        filler = (
            (word in _OPENERS and not (word == "so" and nxt in _SO_KEEPS))
            or (word in _OPENERS_WITH_COMMA and raw.rstrip().endswith(","))
            or word == nxt  # "with, with depression"
            or not word
        )
        if not filler:
            break
        kept = kept[1:]
    return kept


def _trim_ending(kept: list[dict]) -> list[dict]:
    while len(kept) > MIN_WORDS_LEFT and (_norm(kept[-1].get("word")) in _TAIL_FILLERS or not _norm(kept[-1].get("word"))):
        # "I'm not okay." is an ending; a separate "Okay." after a finished sentence is not.
        prev = str(kept[-2].get("word") or "").rstrip()
        gap = _f(kept[-1].get("start")) - _f(kept[-2].get("end"))
        if _norm(kept[-1].get("word")) in ("okay", "ok", "so") and not prev.endswith((".", "!", "?")) and gap < 0.5:
            break
        kept = kept[:-1]
    return kept


def _trim_joins(kept: list[dict], pos: dict[int, int]) -> list[dict]:
    """Drop an "um" that touches a cut. The picture jumps there anyway, so it costs nothing."""
    out = list(kept)
    k = 1
    while k < len(out):
        if pos[out[k]["_wi"]] == pos[out[k - 1]["_wi"]] + 1:
            k += 1
        elif _norm(out[k]["word"]) in _UMS and k + 1 < len(out):
            del out[k]
        elif _norm(out[k - 1]["word"]) in _UMS and k > 1:
            del out[k - 1]
            k -= 1
        else:
            k += 1
    return out


def _rows_from_words(kept: list[dict], pos: dict[int, int], spoken: list[dict], duration: float, tighten: set[int], seg_id_of: dict[int, int]) -> list[dict]:
    """Group kept words into continuous pieces and pad each one without touching a cut word."""
    pieces: list[list[dict]] = []
    for w in kept:
        prev = pieces[-1][-1] if pieces else None
        gap = _f(w["start"]) - _f(prev["end"]) if prev is not None else 0.0
        marked = prev is not None and seg_id_of.get(prev["_wi"]) in tighten and seg_id_of.get(w["_wi"]) != seg_id_of.get(prev["_wi"])
        if prev is not None and pos[w["_wi"]] == pos[prev["_wi"]] + 1 and not (marked and gap > KEPT_PAUSE_SECONDS + 0.15):
            pieces[-1].append(w)
        else:
            pieces.append([w])

    rows: list[dict] = []
    for n, piece in enumerate(pieces):
        first, last = piece[0], piece[-1]
        before = spoken[pos[first["_wi"]] - 1] if pos[first["_wi"]] > 0 else None
        after = spoken[pos[last["_wi"]] + 1] if pos[last["_wi"]] + 1 < len(spoken) else None
        following = pieces[n + 1][0] if n + 1 < len(pieces) else None
        if following is None:
            tail = TAIL_PAD_SECONDS
        elif pos[following["_wi"]] == pos[last["_wi"]] + 1:
            tail = KEPT_PAUSE_SECONDS - LEAD_PAD_SECONDS  # only a silence was cut here
        else:
            tail = JOIN_TAIL_SECONDS
        start = max(0.0, _f(first["start"]) - LEAD_PAD_SECONDS, _f(before["end"]) if before else 0.0)
        end = _f(last["end"]) + tail
        if after is not None:
            end = min(end, max(_f(last["end"]), _f(after["start"]) - NEXT_WORD_GUARD_SEC))
        if duration > 0:
            end = min(end, duration)
        rows.append({
            "start_time_seconds": min(start, _f(first["start"])),
            "end_time_seconds": max(end, _f(first["start"]) + 0.05),
            "first_word_index": first["_wi"],
            "last_word_index": last["_wi"],
            "note": " ".join(str(w.get("word") or "") for w in piece)[:500],
        })
    return rows


def _camera_cues(raw, kept: list[dict], seg_id_of: dict[int, int], pos: dict[int, int], spoken: list[dict]) -> list[dict]:
    """[{time, camera: "A"|"B", why}]: when each shot starts, in recording seconds."""
    cues = []
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        camera = str(row.get("camera") or "").strip().upper()
        first = next((w for w in kept if seg_id_of.get(w["_wi"]) == _i(row.get("from_segment_id"))), None)
        if camera not in ("A", "B") or first is None:
            continue
        before = spoken[pos[first["_wi"]] - 1] if pos[first["_wi"]] > 0 else None
        # Just before the sentence starts, inside the breath and never on the last word.
        time = max(_f(first["start"]) - 0.12, (_f(before["end"]) + _f(first["start"])) / 2 if before else 0.0)
        cues.append({"time": round(time, 3), "camera": camera, "why": str(row.get("why") or "").strip()[:160]})
    return cues


def _script(kept: list[dict], pos: dict[int, int], seg_id_of: dict[int, int], tighten: set[int]) -> str:
    """The reel as it will be heard, with every cut and silence written in."""
    out: list[str] = []
    for k, w in enumerate(kept):
        prev = kept[k - 1] if k else None
        if prev is not None:
            gap = _f(w["start"]) - _f(prev["end"])
            if pos[w["_wi"]] != pos[prev["_wi"]] + 1:
                out.append("[CUT]")
            elif gap >= SHOWN_PAUSE_SECONDS:
                out.append("(pause shortened)" if seg_id_of.get(prev["_wi"]) in tighten else f"(pause {gap:.1f}s)")
        if prev is None or seg_id_of.get(w["_wi"]) != seg_id_of.get(prev["_wi"]):
            out.append(f'[{seg_id_of.get(w["_wi"])}]')
        out.append(str(w.get("word") or ""))
    return " ".join(out)


# ── the final listen ──────────────────────────────────────────────────────────

REVIEW_PROMPT = """You are the finishing editor on a set of Viral Reels. Each reel is one answer from a raw Q&A. Below the raw transcript you get every reel EXACTLY as it will be heard: [12] starts a transcript segment, [CUT] is a place where words were removed, (pause 1.4s) is a silence that will play.

Read each reel out loud in your head as a stranger who only sees the question on screen. Fix ONLY real problems:
- It opens on a false start, a half sentence, "okay", "so", "um", or a repeat of the same words ("Give me one, if you can give me one").
- It starts or ends in the middle of a sentence, or ends before the thought lands.
- Something is missing on either side of a [CUT]: "that person" with nobody named, a comparison with its explanation gone, a sentence that no longer reads as correct speech.
- It is over-cut: several [CUT]s that only removed harmless words. Put the words back by listing the full run of segments and dropping the trims. A natural "um" is better than a jump.
- A short, empty answer was used although another take of the same question explains more.
- A pause that is only the client searching for words or waiting for the interviewer should be shortened. A pause that gives a line weight stays.
Leave good reels alone. Use only segments of that question's own answers.

# Output: ONLY valid JSON. List only the reels you changed, each with ALL of these fields as they should now be:
{"fixes": [{"question_id": 1, "order_mode": "chronological", "segment_ids": [0], "trims": [{"segment_id": 0, "remove": ""}], "tighten_after": [], "camera": [{"from_segment_id": 0, "camera": "A", "why": ""}], "problem": ""}]}
If nothing needs fixing: {"fixes": []}"""

EDIT_FIELDS = ("order_mode", "segment_ids", "trims", "tighten_after", "camera")


def edit_of(row: dict) -> dict:
    """The part of a reel that says how it is cut, copied so it can be cut again."""
    return {k: json.loads(json.dumps(row.get(k))) for k in EDIT_FIELDS if row.get(k) is not None}


def review_text(reels: list[dict], questions: list[dict]) -> str:
    asked = {q["id"]: q for q in questions}
    blocks = []
    for reel in reels:
        q = asked.get(reel.get("question_id"))
        if q:
            edit = {k: v for k, v in (reel.get("edit") or {}).items() if v}
            blocks.append(f'REEL question_id={q["id"]} on screen: "{q["short"]}"\nedit: {json.dumps(edit)}\nheard: {reel.get("script")}')
    return "\n\nTHE REELS AS THEY WILL BE HEARD:\n\n" + "\n\n".join(blocks)


# ── entry point ───────────────────────────────────────────────────────────────

def cut_reel(
    reel: dict,
    words: list[dict],
    segments: list[dict],
    questions: list[dict],
    *,
    allowed_speakers: set[int],
    duration: float = 0.0,
) -> bool:
    """Fill reel["editor_cut_sheet"] and the reel's times. False when nothing is left to cut."""
    seg_by_id = {int(s["id"]): s for s in segments if s.get("id") is not None}
    notes: list[str] = []

    ids = [i for i in extract_reel_segment_ids(reel) if i in seg_by_id]
    ids = [i for i in ids if int(seg_by_id[i].get("speaker", 0) or 0) in allowed_speakers]
    if not ids:
        return False
    ids, dropped = same_answer_ids(ids, reel, questions, seg_by_id)
    if dropped:
        notes.append(f"{dropped} line(s) from a different question were left out. Check that the answer still flows.")
    ids = _dedupe_repeated_segments(list(dict.fromkeys(ids)), seg_by_id)
    order_mode = normalize_order_mode(reel.get("order_mode"))
    if order_mode == "chronological":
        ids = sorted(ids)

    picked: dict[int, int] = {}  # word index -> segment id
    for sid in ids:
        seg = seg_by_id[sid]
        for wi in range(int(seg["word_start_index"]), int(seg["word_end_index"]) + 1):
            picked[wi] = sid
    spoken = []
    for k, w in enumerate(words):
        if str(w.get("word") or "").strip().lower() in ("", "<silence>", "[silence]", "(silence)"):
            continue
        spoken.append({**w, "_wi": int(w.get("index", k))})
    pos = {w["_wi"]: k for k, w in enumerate(spoken)}
    kept = [spoken[pos[wi]] for wi in picked if wi in pos]
    if not kept:
        return False

    kept = _apply_trims(kept, reel.get("trims"), picked)
    kept = _trim_joins(_trim_ending(_trim_opening(kept)), pos)
    tighten = {i for i in (_i(x) for x in reel.get("tighten_after") or []) if i is not None}

    rows = _rows_from_words(kept, pos, spoken, duration, tighten, picked)
    for k, row in enumerate(rows):
        row["order"] = k + 1
        row["role"] = "HOOK" if k == 0 else ("PAYOFF" if k == len(rows) - 1 else "BODY")
        row["label"] = row["role"] if row["role"] != "BODY" else f"BODY {k}"

    total = sum(r["end_time_seconds"] - r["start_time_seconds"] for r in rows)
    text = " ".join(str(w.get("word") or "") for w in kept)
    joins = sum(1 for a, b in zip(kept, kept[1:]) if pos[b["_wi"]] != pos[a["_wi"]] + 1)
    if joins > MANY_JOINS:
        notes.append(f"{joins} cuts inside this answer. Check that it does not feel jumpy.")
    longest = max((_f(b["start"]) - _f(a["end"]) for a, b in zip(kept, kept[1:]) if pos[b["_wi"]] == pos[a["_wi"]] + 1 and picked.get(a["_wi"]) not in tighten), default=0.0)
    if longest >= LONG_PAUSE_SECONDS:
        notes.append(f"A {longest:.1f}s pause was kept because it looked meant. Shorten it if it drags.")
    if total > LONG_REEL_SECONDS:
        notes.append(f"Long answer ({int(total // 60)}:{int(total % 60):02d}), kept whole. Check it holds.")
    if _CRISIS_RE.search(text) and not _HELPLINE_RE.search(text):
        notes.append("Talks about suicide or self-harm with no help line. Add 988 (US) or the local line on screen or in the caption.")

    reel.update({
        "segment_ids": ids,
        "editor_cut_sheet": rows,
        "order_mode": order_mode,
        "assembly_mode": order_mode,
        "start_time_seconds": min(r["start_time_seconds"] for r in rows),
        "end_time_seconds": max(r["end_time_seconds"] for r in rows),
        "duration_seconds": round(total, 1),
        "duration_sec": round(total, 1),
        "hook_line_start_seconds": rows[0]["start_time_seconds"],
        "hook_line_end_seconds": rows[0]["end_time_seconds"],
        "transcript_excerpt": text,
        "review_notes": notes,
        "camera_cues": _camera_cues(reel.get("camera"), kept, picked, pos, spoken),
        "script": _script(kept, pos, picked, tighten),
    })
    question = next((q for q in questions if q["id"] == reel.get("question_id")), None)
    if question:
        reel["question"] = question["question"]
        reel["question_label"] = question["short"]
    return True
