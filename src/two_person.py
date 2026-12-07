"""Two-person documentaries: reels that feature both people.

The default selection keeps one speaker, whoever talks the most, and drops every
other speaker's words. That is right for a one-person interview, but for a
couple or two partners it leaves one of them out of almost every reel. This
module holds what is different when the editor ticks "Two people": the prompt
section that replaces the one-speaker rule, how the two people are found, and the
balance check that runs on the set.

Nothing here runs unless two_person is requested; the default path is unchanged.
"""
from __future__ import annotations

# The share of reel time the less-heard person must get before the set counts as
# balanced. Below it, selection runs once more with a note saying who was left out.
MIN_SHARE = 0.35
# Retry only when the quieter person actually talks enough in the documentary to
# fill reels: a person with under this share of the two people's speaking time
# cannot be given an equal half without padding.
RETRY_ONLY_ABOVE = 0.2

ONE_SPEAKER_POINTER = "see the ONE SPEAKER ONLY rule below"
TWO_SPEAKER_POINTER = "see the TWO PEOPLE rule below"

ONE_SPEAKER_RULE_START = "# ONE SPEAKER ONLY (hard rule)\n"
ONE_SPEAKER_RULE_END = "\n\n# Who these reels are for"

TWO_PERSON_BLOCK = """# TWO PEOPLE (hard rule)
This documentary features TWO people together: a couple, business partners, co-founders, or family who run something together. Speaker {{SUBJECT_A}} and Speaker {{SUBJECT_B}} are the two subjects (the two people who talk the most). EVERY segment in EVERY reel must be one of these two people's own words. Never select a segment from any other speaker: not the interviewer's questions, not a crew member, not a reaction from anyone else. Check the "speaker=" field on every segment id before selecting it.

# BOTH PEOPLE, EQUALLY (hard rule)
Both people paid to be in this episode and both will post these reels. A set where one of them barely speaks is a failed set, however good the clips are.
- Give both people real screen time. Across the whole set, neither person may carry less than about 40% of the total reel time, unless one of them genuinely barely speaks in the documentary.
- Mix three kinds of reels: reels led by Speaker {{SUBJECT_A}}, reels led by Speaker {{SUBJECT_B}}, and DUO reels where both speak (one sets up, the other answers, adds a side, or finishes the thought). Aim for roughly a third of each when the material allows.
- Do NOT default to whoever talks more, talks first, or sounds more polished. Go looking through the quieter person's lines for their best stories, opinions and moments: they almost always have them.
- A DUO reel must flow for a cold viewer: the hand-off between them must make sense, and each person's part must be a complete thought. Never cut one of them off mid-sentence to switch to the other.
- In a reel led by one person, a short line from the other person is fine when it completes or answers the moment."""

ONE_SPEAKER_ENDING = "the reel must end on Speaker {{MAIN_SPEAKER_ID}}'s own landed thought, not on someone else's voice."
TWO_SPEAKER_ENDING = "the reel must end on a landed thought from one of the two subjects (Speaker {{SUBJECT_A}} or Speaker {{SUBJECT_B}}), not on the interviewer or anyone else."

ONE_SPEAKER_LOOKAHEAD = "read the next segment spoken by Speaker {{MAIN_SPEAKER_ID}} after your current last segment."
TWO_SPEAKER_LOOKAHEAD = "read the next segment spoken by either subject after your current last segment."

ONE_SUBJECT_AUDIENCE = "This subject is a PAYING CLIENT"
TWO_SUBJECT_AUDIENCE = "Here the subject is the PAIR: both people are PAYING CLIENTS, and each must see themselves in this set. The pair is a PAYING CLIENT"


def two_person_prompt(one_person_prompt: str) -> str:
    """The analyzer prompt with the one-speaker rule swapped for the two-people rules.

    Every swap must find its text; if the base prompt is reworded, this raises
    instead of quietly sending a prompt that still says "one speaker only".
    """
    start = one_person_prompt.find(ONE_SPEAKER_RULE_START)
    end = one_person_prompt.find(ONE_SPEAKER_RULE_END, start)
    if start < 0 or end < 0:
        raise ValueError("two-person prompt: the ONE SPEAKER ONLY section was not found in the analyzer prompt")
    text = one_person_prompt[:start] + TWO_PERSON_BLOCK + one_person_prompt[end:]
    for old, new in (
        (ONE_SPEAKER_POINTER, TWO_SPEAKER_POINTER),
        (ONE_SPEAKER_ENDING, TWO_SPEAKER_ENDING),
        (ONE_SPEAKER_LOOKAHEAD, TWO_SPEAKER_LOOKAHEAD),
        (ONE_SUBJECT_AUDIENCE, TWO_SUBJECT_AUDIENCE),
    ):
        if old not in text:
            raise ValueError(f"two-person prompt: expected text not found: {old[:60]!r}")
        text = text.replace(old, new)
    if "{{MAIN_SPEAKER_ID}}" in text:
        raise ValueError("two-person prompt: a one-speaker reference is left in the prompt")
    return text


def _seconds(seg: dict) -> float:
    try:
        return max(0.0, float(seg.get("end") or 0) - float(seg.get("start") or 0))
    except (TypeError, ValueError):
        return 0.0


def _speaker(seg: dict) -> int:
    try:
        return int(seg.get("speaker", 0) or 0)
    except (TypeError, ValueError):
        return 0


def speaking_time(segments: list[dict]) -> dict[int, float]:
    totals: dict[int, float] = {}
    for seg in segments:
        totals[_speaker(seg)] = totals.get(_speaker(seg), 0.0) + _seconds(seg)
    return totals


def identify_subjects(segments: list[dict]) -> list[int]:
    """The two people who talk the most, most first. One id when only one speaker label exists."""
    totals = speaking_time(segments)
    ranked = sorted(totals.items(), key=lambda item: item[1], reverse=True)
    return [speaker for speaker, _ in ranked[:2]] or [0]


def reel_time_by_speaker(reels: list[dict], seg_by_id: dict[int, dict]) -> dict[int, float]:
    """Seconds each speaker fills across the set's picked segments."""
    totals: dict[int, float] = {}
    for reel in reels:
        for sid in reel.get("segment_ids") or []:
            seg = seg_by_id.get(sid)
            if seg is not None:
                totals[_speaker(seg)] = totals.get(_speaker(seg), 0.0) + _seconds(seg)
    return totals


def balance(reels: list[dict], seg_by_id: dict[int, dict], subjects: list[int]) -> dict:
    """Each subject's share of the two subjects' reel time (0 to 1), and the smaller share."""
    totals = reel_time_by_speaker(reels, seg_by_id)
    both = sum(totals.get(s, 0.0) for s in subjects)
    shares = {s: (totals.get(s, 0.0) / both if both else 0.0) for s in subjects}
    return {"subjects": subjects, "shares": shares, "min_share": min(shares.values()) if shares else 0.0}


def needs_retry(result: dict, segments: list[dict]) -> bool:
    """True when the quieter person got too little of the set but talks enough to have more."""
    subjects = result["subjects"]
    if len(subjects) < 2 or result["min_share"] >= MIN_SHARE:
        return False
    totals = speaking_time(segments)
    both = sum(totals.get(s, 0.0) for s in subjects)
    quiet = min(subjects, key=lambda s: result["shares"].get(s, 0.0))
    return both > 0 and totals.get(quiet, 0.0) / both >= RETRY_ONLY_ABOVE


def retry_note(result: dict) -> str:
    """Appended to the transcript for the one corrective selection."""
    quiet = min(result["subjects"], key=lambda s: result["shares"].get(s, 0.0))
    share = round(result["shares"].get(quiet, 0.0) * 100)
    return (
        "\n\n---\nIMPORTANT: a first attempt at this set gave Speaker "
        f"{quiet} only about {share}% of the reel time. That fails the BOTH PEOPLE, EQUALLY rule. "
        f"Rebuild the whole set so Speaker {quiet} leads several reels and appears in the duo reels, "
        "and neither person carries less than about 40% of the total reel time."
    )


def lead_speaker(reel: dict, seg_by_id: dict[int, dict], subjects: list[int]) -> str:
    """Which subject carries the reel: their speaker number, or "both" when neither has 70% of it."""
    totals = reel_time_by_speaker([reel], seg_by_id)
    both = sum(totals.get(s, 0.0) for s in subjects)
    if not both:
        return ""
    top = max(subjects, key=lambda s: totals.get(s, 0.0))
    return str(top) if totals.get(top, 0.0) / both >= 0.7 or len(subjects) < 2 else "both"
