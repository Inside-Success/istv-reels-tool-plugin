"""Viral reels: a Viral Reels Shoot (rapid-fire Q&A with retakes) keeps only the picked takes.

Run from the repo root:  python -m unittest tests.test_viral_reels
No network: the Claude calls are replaced with fakes that return chosen segment ids.
"""
from __future__ import annotations

import json
import unittest
from contextlib import contextmanager

from src import analyzer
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
        self.assertIn("# One answer = one reel", system)
        self.assertIn("# GOOD TAKES ONLY (hard rule)", system)
        self.assertIn("# ONE SPEAKER ONLY (hard rule)", system)
        self.assertIn("Make up to 25 reels", system, "the viral count is not forced to 3/5/10/12")
        self.assertNotIn("BRAND STORY REELS", system)
        self.assertNotIn("cover the WHOLE documentary", system)
        self.assertNotIn("{{", system)

    def test_viral_reels_count_is_capped(self):
        self.assertIn(f"Make up to {analyzer.VIRAL_MAX_REELS} reels", self._system(viral_reels=True, num_reels=500))

    def test_regular_reels_keep_the_documentary_prompt(self):
        system = self._system()
        self.assertIn("BRAND STORY REELS", system)
        self.assertNotIn("Viral Reels Shoot", system)
        self.assertNotIn("GOOD TAKES", system)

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

    def test_regular_run_is_unmarked(self):
        analysis, fake = self._run(self._answer([3, 4, 6]))
        self.assertNotIn("Viral Reels Shoot", fake.calls[0]["system"])
        self.assertNotIn("viral_reels", analysis)


if __name__ == "__main__":
    unittest.main()
