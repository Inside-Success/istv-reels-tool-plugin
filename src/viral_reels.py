"""Viral reels: turn Claude's picks from a Viral Reels Shoot into the exact cuts.

Used ONLY when a request asks for viral_reels (the panel's "Viral reels" button).
The documentary path never imports a rule from here.

What is different from the documentary cutter (src/cutter.py):
- The answer decides the length. Nothing is trimmed to a target and nothing is
  added to reach one.
- A reel stays inside ONE question. Claude lists the questions it found in the
  transcript with the segments of every take; a pick from another question is
  dropped here, whatever the prompt was told.
- Cuts are made on words, so a filler opening ("Okay, so..."), a false start or a
  flub in the middle of a sentence can go without losing the sentence.
- Long silences inside an answer are tightened.
"""
from __future__ import annotations

import re

from src.cutter import (
    LEAD_PAD_SECONDS,
    NEXT_WORD_GUARD_SEC,
    TAIL_PAD_SECONDS,
    _dedupe_repeated_segments,
    extract_reel_segment_ids,
    normalize_order_mode,
)

MAX_PAUSE_SECONDS = 1.0   # a silence longer than this inside an answer is tightened...
KEPT_PAUSE_SECONDS = 0.4  # ...to about this
JOIN_TAIL_SECONDS = 0.15  # breath kept after a piece that is followed by another
FALLBACK_GAP_SECONDS = 90.0  # used only when the picks cannot be tied to a question
LONG_REEL_SECONDS = 120.0  # not trimmed, only flagged for the editor
MIN_WORDS_LEFT = 4

# Words that say nothing at the very start of a reel.
_OPENERS = {"okay", "ok", "so", "um", "uh", "umm", "uhh", "erm", "well", "yeah", "and", "but", "basically"}
_OPENERS_WITH_COMMA = {"right", "like", "alright"}
# "So many people..." is a real sentence, not a filler opening.
_SO_KEEPS = {"many", "much", "far", "few", "long", "often", "little", "what"}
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


# ── the questions Claude found ────────────────────────────────────────────────

def normalize_questions(raw) -> list[dict]:
    """[{id, question, label, takes: [(first_id, last_id), ...]}] from Claude's JSON."""
    out: list[dict] = []
    seen: set[int] = set()
    for row in raw if isinstance(raw, list) else []:
        if not isinstance(row, dict):
            continue
        qid = _i(row.get("id"))
        if qid is None or qid in seen:
            continue
        takes = []
        for take in row.get("takes") or []:
            if not isinstance(take, dict):
                continue
            a, b = _i(take.get("first_segment_id")), _i(take.get("last_segment_id"))
            if a is not None and b is not None:
                takes.append((min(a, b), max(a, b)))
        seen.add(qid)
        out.append({
            "id": qid,
            "question": str(row.get("question") or "").strip(),
            "label": str(row.get("label") or "").strip(),
            "takes": takes,
            "skip_reason": str(row.get("skip_reason") or "").strip(),
        })
    return out


def unanswered(questions: list[dict], reels: list[dict]) -> list[dict]:
    """Questions that came back with neither a reel nor a reason for having none."""
    have = {r.get("question_id") for r in reels}
    return [q for q in questions if q["id"] not in have and not q["skip_reason"]]


def missing_note(questions: list[dict], missing: list[dict]) -> str:
    """Added to the transcript to get the reels a first answer left out."""
    ids = {q["id"] for q in missing}
    listed = [
        f'id={q["id"]} "{q["question"]}" takes: ' + (", ".join(f"[{a}]-[{b}]" for a, b in q["takes"]) or "unknown")
        for q in questions if q["id"] in ids
    ]
    return (
        "\n\nSTEP 1 IS ALREADY DONE for this transcript. These questions still need a reel:\n" + "\n".join(listed)
        + "\nReturn ONLY these questions, with the same ids, and one reel for each. Give a skip_reason only where no take has a usable answer."
    )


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


def _rows_from_words(kept: list[dict], pos: dict[int, int], spoken: list[dict], duration: float) -> list[dict]:
    """Group kept words into continuous pieces and pad each one without touching a cut word."""
    pieces: list[list[dict]] = []
    for w in kept:
        prev = pieces[-1][-1] if pieces else None
        if prev is not None and pos[w["_wi"]] == pos[prev["_wi"]] + 1 and _f(w["start"]) - _f(prev["end"]) <= MAX_PAUSE_SECONDS:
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
    kept = _trim_ending(_trim_opening(kept))

    rows = _rows_from_words(kept, pos, spoken, duration)
    for k, row in enumerate(rows):
        row["order"] = k + 1
        row["role"] = "HOOK" if k == 0 else ("PAYOFF" if k == len(rows) - 1 else "BODY")
        row["label"] = row["role"] if row["role"] != "BODY" else f"BODY {k}"

    total = sum(r["end_time_seconds"] - r["start_time_seconds"] for r in rows)
    text = " ".join(str(w.get("word") or "") for w in kept)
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
    })
    question = next((q for q in questions if q["id"] == reel.get("question_id")), None)
    if question:
        reel["question"] = reel.get("question") or question["question"]
        reel["question_label"] = reel.get("question_label") or question["label"]
    return True
