"""Viral reels: a Viral Reels Shoot (rapid-fire Q&A with retakes) keeps only the picked takes.

Run from the repo root:  python -m unittest tests.test_viral_reels
No network: the Claude calls are replaced with fakes that return chosen segment ids.
"""
from __future__ import annotations

import hashlib
import json
import unittest
from contextlib import contextmanager

from src import analyzer, viral_reels
from src.cutter import build_reel_cut_sheet
from src.transcript_segments import build_sentence_segments

SPEAKER = 0

# One speaker doing retakes. Each line is its own segment (long pauses between).
SCRIPT = [
    "I started this company with two hundred dollars and a laptop.",   # 0 take 1, flubbed below
    "I started I started this um company with",                         # 1 abandoned take
    "sorry let me do that again",                                        # 2 talking to the crew
    "I started this company with two hundred dollars and a laptop.",   # 3 clean take
    "Three years later we serve forty thousand families every month.",  # 4 clean
    "Three years later we serve forty thousand families every month.",  # 5 duplicate take
    "That is the whole point of the work we do.",                        # 6 clean landing
]


def _words() -> list[dict]:
    words, t, i = [], 0.0, 0
    for sentence in SCRIPT:
        for token in sentence.split():
            words.append({"index": i, "word": token, "start": round(t, 2), "end": round(t + 0.3, 2), "speaker": SPEAKER})
            t += 0.35
            i += 1
        t += 1.2  # a long pause: every line becomes its own segment
    return words


WORDS = _words()
SEGMENTS = build_sentence_segments(WORDS, 120.0)


class _FakeStream:
    def __init__(self, text: str) -> None:
        self.text = text

    def get_final_text(self) -> str:
        return self.text


class _FakeClient:
    def __init__(self, answers: list[str]) -> None:
        self.answers = list(answers)
        self.calls: list[dict] = []
        outer = self

        class _Messages:
            @contextmanager
            def stream(self, **kwargs):
                outer.calls.append(kwargs)
                yield _FakeStream(outer.answers.pop(0))

        self.messages = _Messages()


class Segments(unittest.TestCase):
    def test_each_take_is_its_own_segment(self):
        self.assertEqual(len(SEGMENTS), len(SCRIPT))


class Prompt(unittest.TestCase):
    def _system(self, **kwargs) -> str:
        client = _FakeClient(['{"reels": []}'])
        analyzer.select_reels(SEGMENTS, client=client, segmented_text="x", **kwargs)
        return client.calls[0]["system"]

    def test_viral_reels_uses_its_own_prompt_not_the_documentary_one(self):
        system = self._system(viral_reels=True, num_reels=25, main_speaker_id=SPEAKER)
        self.assertIn("Viral Reels Shoot", system)
        self.assertIn("# STEP 1: find every question", system)
        self.assertIn("STAY INSIDE THE QUESTION (hard rule)", system)
        self.assertIn("There is no target length", system)
        self.assertNotIn("sweet spot", system)
        self.assertIn("# ONE SPEAKER ONLY (hard rule)", system)
        self.assertIn("EVERY question the client answered becomes exactly ONE reel", system)
        self.assertNotIn("Make up to", system)
        self.assertNotIn("BRAND STORY REELS", system)
        self.assertNotIn("cover the WHOLE documentary", system)
        self.assertNotIn("{{", system)

    def test_viral_prompt_does_not_depend_on_a_count(self):
        self.assertEqual(self._system(viral_reels=True, num_reels=3), self._system(viral_reels=True, num_reels=500))

    def test_regular_reels_keep_the_documentary_prompt(self):
        system = self._system()
        self.assertIn("BRAND STORY REELS", system)
        self.assertNotIn("Viral Reels Shoot", system)
        self.assertNotIn("STEP 1: find every question", system)

    def test_works_with_two_person_mode(self):
        system = self._system(subject_speakers=[0, 1], viral_reels=True)
        self.assertIn("# TWO PEOPLE (hard rule)", system)
        self.assertIn("Viral Reels Shoot", system)
        self.assertNotIn("ONE SPEAKER ONLY", system)
        self.assertNotIn("{{", system)


class Cutter(unittest.TestCase):
    def _sheet(self, ids: list[int], **kwargs) -> tuple[list[dict], list[int]]:
        reel = {"segment_ids": list(ids), "order_mode": "chronological"}
        sheet = build_reel_cut_sheet(WORDS, reel, SEGMENTS, video_duration=120.0, max_len=90.0, **kwargs)
        return sheet, reel["segment_ids"]

    def test_viral_reels_keeps_only_the_picked_takes(self):
        _sheet, ids = self._sheet([3, 4, 6], viral_reels=True)
        self.assertEqual(ids, [3, 4, 6], "the flubbed take, the crew line and the duplicate stay out")

    def test_regular_mode_still_bridges_the_gap(self):
        # The regular cutter fills short gaps between picks; that is what would put a
        # bad take back in raw footage, and why viral reels mode turns it off.
        _sheet, ids = self._sheet([3, 4, 6])
        self.assertIn(5, ids)

    def test_viral_reels_never_cuts_past_the_last_picked_word(self):
        sheet, _ids = self._sheet([3, 4], viral_reels=True)
        last_word_end = float(WORDS[int(SEGMENTS[4]["word_end_index"])]["end"])
        next_word_start = float(WORDS[int(SEGMENTS[5]["word_start_index"])]["start"])
        self.assertLess(float(sheet[-1]["end_time_seconds"]), next_word_start)
        self.assertGreaterEqual(float(sheet[-1]["end_time_seconds"]), last_word_end)


class AnalyzeEndToEnd(unittest.TestCase):
    def _run(self, answer: str, **kwargs) -> tuple[dict, _FakeClient]:
        fake = _FakeClient([answer])
        originals = (analyzer.Anthropic, analyzer._extract_brand_story)
        analyzer.Anthropic = lambda api_key=None: fake
        analyzer._extract_brand_story = lambda *a, **k: {}
        try:
            transcript = {"words": WORDS, "duration": 120.0}
            return analyzer.analyze_with_claude(transcript, "test-model", "key", num_reels=3, **kwargs), fake
        finally:
            analyzer.Anthropic, analyzer._extract_brand_story = originals

    @staticmethod
    def _answer(ids: list[int]) -> str:
        reel = {"rank": 1, "segment_ids": ids, "title": "t", "caption": "c", "spoken_hook": "h", "order_mode": "chronological"}
        return json.dumps({"reels": [reel], "documentary_summary": "s", "recommendations": {}})

    def test_viral_reels_run_marks_the_analysis_and_keeps_the_picks(self):
        analysis, fake = self._run(self._answer([3, 4, 6]), viral_reels=True)
        self.assertIn("Viral Reels Shoot", fake.calls[0]["system"])
        self.assertTrue(analysis["viral_reels"])
        self.assertEqual(analysis["reels"][0]["segment_ids"], [3, 4, 6])

    def _shoot(self, answers, count):
        words, _ = _talk(*[(0, " ".join(hashlib.md5(f"{n}-{k}".encode()).hexdigest()[:6] for k in range(8)) + ".", 2.0) for n in range(count)])
        fake = _FakeClient(answers)
        originals = (analyzer.Anthropic, analyzer._extract_brand_story)
        analyzer.Anthropic = lambda api_key=None: fake
        analyzer._extract_brand_story = lambda *a, **k: {}
        try:
            return analyzer.analyze_with_claude({"words": words, "duration": 900.0}, "m", "key", num_reels=10, viral_reels=True), fake
        finally:
            analyzer.Anthropic, analyzer._extract_brand_story = originals

    @staticmethod
    def _q(n, **extra):
        return {"id": n, "question": f"Q{n}", "takes": [{"first_segment_id": n, "last_segment_id": n}], **extra}

    @staticmethod
    def _r(n):
        return {"rank": n + 1, "score": 90 - n, "question_id": n, "segment_ids": [n], "title": "t"}

    def test_every_answered_question_gets_a_reel_however_many(self):
        for count in (12, 35, 60):
            answer = json.dumps({"questions": [self._q(n) for n in range(count)], "reels": [self._r(n) for n in range(count)]})
            analysis, fake = self._shoot([answer], count)
            self.assertEqual(len(analysis["reels"]), count)
            self.assertEqual([r["id"] for r in analysis["reels"]], list(range(1, count + 1)))
            self.assertEqual(len(fake.calls), 1)

    def test_a_question_left_out_without_a_reason_is_asked_for_again(self):
        first = json.dumps({
            "questions": [self._q(0), self._q(1), self._q(2, skip_reason="He refused to answer"), self._q(3)],
            "reels": [self._r(0)],
        })
        second = json.dumps({"questions": [self._q(1), self._q(3, skip_reason="Every take breaks off")], "reels": [self._r(1), self._r(0)]})
        analysis, fake = self._shoot([first, second], 4)
        self.assertEqual(sorted(r["question_id"] for r in analysis["reels"]), [0, 1])
        note = fake.calls[1]["messages"][0]["content"]
        self.assertIn('id=1 "Q1"', note)
        self.assertNotIn('id=2 "Q2"', note)
        self.assertEqual([q["skip_reason"] for q in analysis["questions"]], ["", "", "He refused to answer", "Every take breaks off"])

    def test_regular_run_is_unmarked(self):
        analysis, fake = self._run(self._answer([3, 4, 6]))
        self.assertNotIn("Viral Reels Shoot", fake.calls[0]["system"])
        self.assertNotIn("viral_reels", analysis)


# ── src/viral_reels.py ─────────────────────────────────────────────────────────

def _talk(*lines):
    """(speaker, text, pause after) lines -> words with times. 0.3s a word, 0.35s apart."""
    words, t = [], 0.0
    for speaker, text, pause in lines:
        for token in text.split():
            words.append({"index": len(words), "word": token, "start": round(t, 2), "end": round(t + 0.3, 2), "speaker": speaker})
            t += 0.35
        t += pause
    return words, build_sentence_segments(words, t)


def _cut(words, segments, ids, questions=(), **reel):
    reel = {"segment_ids": list(ids), "order_mode": "chronological", **reel}
    ok = viral_reels.cut_reel(reel, words, segments, viral_reels.normalize_questions(list(questions)), allowed_speakers={0})
    return reel if ok else None


class ViralCuts(unittest.TestCase):
    def test_long_answer_is_kept_whole(self):
        # 40 different sentences, about 2:50: far over the documentary cap of 80s.
        words, segs = _talk(*[(0, " ".join(hashlib.md5(f"{n}-{k}".encode()).hexdigest()[:6] for k in range(9)) + f" end{n}.", 0.7) for n in range(40)])
        reel = _cut(words, segs, range(len(segs)))
        self.assertEqual(reel["segment_ids"], list(range(len(segs))))
        self.assertGreater(reel["duration_seconds"], 150)
        self.assertTrue(reel["transcript_excerpt"].endswith("end39."))
        self.assertTrue(any("Long answer" in n for n in reel["review_notes"]))

    def test_short_answer_is_not_padded(self):
        words, segs = _talk((0, "It is survival and not laziness.", 1.0), (0, "Sorry let me try that again.", 1.0))
        self.assertLess(_cut(words, segs, [0])["duration_seconds"], 3)

    def test_filler_opening_and_stray_okay_are_trimmed(self):
        words, segs = _talk((0, "Okay, so with, with depression you become a great actor. Okay.", 1.0))
        self.assertEqual(_cut(words, segs, [0])["transcript_excerpt"], "with depression you become a great actor.")

    def test_real_openings_and_endings_survive(self):
        for line in ("So many people hide it at work.", "Right now the answer is 988.", "Some days I am not okay."):
            words, segs = _talk((0, line, 1.0))
            self.assertEqual(_cut(words, segs, [0])["transcript_excerpt"], line)

    def test_marked_words_are_removed_and_bad_instructions_ignored(self):
        words, segs = _talk((0, "Um, basically the quick answer to that is if you break an arm you put it in a cast.", 1.0))
        good = _cut(words, segs, [0], trims=[{"segment_id": 0, "remove": "um basically the quick answer to that is"}])
        self.assertEqual(good["transcript_excerpt"], "if you break an arm you put it in a cast.")
        bad = _cut(words, segs, [0], trims=[{"segment_id": 0, "remove": "words he never said"}, {"segment_id": 9, "remove": "arm"}, "junk"])
        self.assertTrue(bad["transcript_excerpt"].startswith("the quick answer"))

    def test_middle_trim_never_plays_the_removed_words(self):
        words, segs = _talk((0, "Give them time I mean wait give them space to heal.", 1.0))
        reel = _cut(words, segs, [0], trims=[{"segment_id": 0, "remove": "I mean wait give them"}])
        for w in words[3:8]:
            mid = (w["start"] + w["end"]) / 2
            self.assertFalse(any(r["start_time_seconds"] < mid < r["end_time_seconds"] for r in reel["editor_cut_sheet"]), w["word"])

    def test_lines_from_another_question_are_dropped(self):
        words, segs = _talk(
            (1, "Should I ask again?", 1.0), (0, "The person knows what they need to heal.", 1.0),
            (1, "How far do you push?", 1.0), (0, "Get them out when they are ready to go.", 1.0),
        )
        questions = [
            {"id": 1, "question": "Should I ask again?", "label": "Should I ask again", "takes": [{"first_segment_id": 1, "last_segment_id": 1}]},
            {"id": 2, "question": "How far do you push?", "takes": [{"first_segment_id": 3, "last_segment_id": 3}]},
        ]
        reel = _cut(words, segs, [1, 3], questions, question_id=1)
        self.assertEqual(reel["segment_ids"], [1])
        self.assertEqual(reel["question"], "Should I ask again?")
        self.assertEqual(reel["question_label"], "Should I ask again")
        self.assertTrue(reel["review_notes"])

    def test_two_far_apart_takes_of_the_same_question_may_join(self):
        words, segs = _talk((0, "First take of this answer here.", 1200.0), (0, "Second take finishes the same answer.", 1.0))
        questions = [{"id": 1, "question": "Q", "takes": [{"first_segment_id": 0, "last_segment_id": 0}, {"first_segment_id": 1, "last_segment_id": 1}]}]
        self.assertEqual(_cut(words, segs, [0, 1], questions, question_id=1)["segment_ids"], [0, 1])
        # With no question to tie them to, minutes-apart pieces are not joined.
        self.assertEqual(len(_cut(words, segs, [0, 1])["segment_ids"]), 1)

    def test_long_silence_is_tightened_without_losing_words(self):
        words, segs = _talk((0, "The laugh was real for me.", 2.5), (0, "But so was the depression.", 1.0))
        reel = _cut(words, segs, [0, 1])
        self.assertEqual(len(reel["editor_cut_sheet"]), 2)
        self.assertLess(reel["duration_seconds"], words[-1]["end"] - 1.5)
        self.assertEqual(len(reel["transcript_excerpt"].split()), len(words))

    def test_hook_pull_keeps_the_playback_order(self):
        words, segs = _talk((0, "The setup comes first in the room.", 1.0), (0, "The strongest line comes last.", 1.0))
        reel = _cut(words, segs, [1, 0], order_mode="hook_pull")
        starts = [r["start_time_seconds"] for r in sorted(reel["editor_cut_sheet"], key=lambda r: r["order"])]
        self.assertGreater(starts[0], starts[1])

    def test_suicide_without_a_help_line_is_flagged(self):
        words, segs = _talk((0, "They go home that evening and take their life.", 1.0), (0, "If you feel suicidal call 988 right now.", 1.0))
        self.assertTrue(any("988" in n for n in _cut(words, segs, [0])["review_notes"]))
        self.assertEqual(_cut(words, segs, [1])["review_notes"], [])

    def test_one_reel_per_question(self):
        reels = [{"n": 1, "question_id": 5, "score": 70}, {"n": 2, "question_id": 5, "score": 90}, {"n": 3, "question_id": None}]
        self.assertEqual([r["n"] for r in viral_reels.one_reel_per_question(reels)], [2, 3])


if __name__ == "__main__":
    unittest.main()
