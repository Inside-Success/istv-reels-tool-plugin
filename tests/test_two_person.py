"""Two-person documentaries: both people are kept and balanced; one-person runs are unchanged.

Run from the repo root:  python -m unittest tests.test_two_person
No network: the Claude calls are replaced with fakes that return chosen segment ids.
"""
from __future__ import annotations

import unittest
from contextlib import contextmanager

from src import analyzer
from src import two_person as duo
from src.transcript_segments import build_sentence_segments

INTERVIEWER, MELANIE, JEFF = 0, 1, 2

# (speaker, sentence) in spoken order. Melanie talks the most, Jeff a bit less,
# the interviewer only asks short questions.
SCRIPT = [
    (INTERVIEWER, "How did the two of you start the business?"),
    (MELANIE, "We started the company in our garage with one van and a lot of nerve."),
    (MELANIE, "I handled the customers and the books while the kids were asleep."),
    (JEFF, "I was the one fixing the van every other week because we could not afford a new one."),
    (MELANIE, "The first big contract came from a school district that nobody else wanted to serve."),
    (JEFF, "I drove that route myself for two years and learned every family's name."),
    (INTERVIEWER, "What did you learn from working together?"),
    (MELANIE, "We learned to split the work by strengths instead of by titles."),
    (JEFF, "She is the strategist and I am the one who makes the plan work on the road."),
    (MELANIE, "Today we run forty vans across three counties and still answer the phones ourselves."),
    (JEFF, "Our advice is simple: never let the business become the only thing you talk about at dinner."),
]


def _words() -> list[dict]:
    words, t = [], 0.0
    for speaker, sentence in SCRIPT:
        for token in sentence.split():
            words.append({"word": token, "start": round(t, 2), "end": round(t + 0.3, 2), "speaker": speaker})
            t += 0.35
        t += 0.8
    return words


TRANSCRIPT = {"words": _words(), "duration": 200.0}
SEGMENTS = build_sentence_segments(TRANSCRIPT["words"], 200.0)
SEG_IDS = {speaker: [int(s["id"]) for s in SEGMENTS if s["speaker"] == speaker] for speaker in (INTERVIEWER, MELANIE, JEFF)}


def _reel(rank: int, ids: list[int]) -> dict:
    return {"rank": rank, "segment_ids": ids, "title": f"Reel {rank}", "caption": "c", "spoken_hook": "h"}


class _FakeStream:
    def __init__(self, text: str) -> None:
        self.text = text

    def get_final_text(self) -> str:
        return self.text


class _FakeClient:
    """Records each system prompt and user message, and answers with the next canned JSON."""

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


class TwoPersonPrompt(unittest.TestCase):
    def test_swaps_every_one_speaker_rule_for_the_two_people_rules(self):
        text = duo.two_person_prompt(analyzer.ANALYZER_PROMPT)
        self.assertIn("# TWO PEOPLE (hard rule)", text)
        self.assertIn("# BOTH PEOPLE, EQUALLY (hard rule)", text)
        self.assertNotIn("ONE SPEAKER ONLY", text)
        self.assertNotIn("{{MAIN_SPEAKER_ID}}", text)
        self.assertIn("{{SUBJECT_A}}", text)
        # The rest of the prompt (coverage, hooks, endings, JSON shape) is the same one-person prompt.
        self.assertIn("# THE #1 RULE — cover the WHOLE documentary", text)
        self.assertIn('"reels": [', text)

    def test_the_one_person_prompt_is_not_changed(self):
        self.assertIn("# ONE SPEAKER ONLY (hard rule)", analyzer.ANALYZER_PROMPT)
        self.assertNotIn("TWO PEOPLE", analyzer.ANALYZER_PROMPT)

    def test_a_reworded_base_prompt_fails_loudly_instead_of_sending_one_speaker_rules(self):
        with self.assertRaises(ValueError):
            duo.two_person_prompt(analyzer.ANALYZER_PROMPT.replace("# ONE SPEAKER ONLY (hard rule)", "# ONLY ONE"))

    def test_select_reels_sends_the_two_people_prompt_with_both_speaker_numbers(self):
        client = _FakeClient(['{"reels": []}'])
        analyzer.select_reels(SEGMENTS, client=client, segmented_text="x", subject_speakers=[MELANIE, JEFF])
        system = client.calls[0]["system"]
        self.assertIn(f"Speaker {MELANIE} and Speaker {JEFF} are the two subjects", system)
        self.assertNotIn("ONE SPEAKER ONLY", system)

    def test_select_reels_without_subjects_sends_the_one_person_prompt(self):
        client = _FakeClient(['{"reels": []}'])
        analyzer.select_reels(SEGMENTS, client=client, segmented_text="x", main_speaker_id=MELANIE)
        system = client.calls[0]["system"]
        self.assertIn(f"Speaker {MELANIE} is the main subject", system)
        self.assertNotIn("TWO PEOPLE", system)


class Subjects(unittest.TestCase):
    def test_the_two_people_who_talk_most_are_the_subjects_not_the_interviewer(self):
        self.assertEqual(duo.identify_subjects(SEGMENTS), [MELANIE, JEFF])

    def test_balance_and_lead_speaker(self):
        seg_by_id = {int(s["id"]): s for s in SEGMENTS}
        only_melanie = [_reel(1, SEG_IDS[MELANIE][:2]), _reel(2, SEG_IDS[MELANIE][2:])]
        result = duo.balance(only_melanie, seg_by_id, [MELANIE, JEFF])
        self.assertEqual(result["min_share"], 0.0)
        self.assertTrue(duo.needs_retry(result, SEGMENTS))
        self.assertIn(f"Speaker {JEFF} only about 0%", duo.retry_note(result))
        duo_reel = _reel(3, [SEG_IDS[MELANIE][0], SEG_IDS[JEFF][0]])
        self.assertEqual(duo.lead_speaker(duo_reel, seg_by_id, [MELANIE, JEFF]), "both")
        self.assertEqual(duo.lead_speaker(only_melanie[0], seg_by_id, [MELANIE, JEFF]), str(MELANIE))


class AnalyzeEndToEnd(unittest.TestCase):
    """analyze_with_claude with the Claude calls faked; everything after selection is the real code."""

    def _run(self, answers: list[str], **kwargs) -> tuple[dict, _FakeClient]:
        fake = _FakeClient(answers)
        originals = (analyzer.Anthropic, analyzer._extract_brand_story)
        analyzer.Anthropic = lambda api_key=None: fake
        analyzer._extract_brand_story = lambda *a, **k: {}
        try:
            return analyzer.analyze_with_claude(dict(TRANSCRIPT), "test-model", "key", num_reels=3, **kwargs), fake
        finally:
            analyzer.Anthropic, analyzer._extract_brand_story = originals

    @staticmethod
    def _answer(reels: list[dict]) -> str:
        import json
        return json.dumps({"reels": reels, "documentary_summary": "s", "recommendations": {}})

    def test_two_person_keeps_both_people_drops_the_interviewer_and_retries_a_one_sided_set(self):
        m, j, i = SEG_IDS[MELANIE], SEG_IDS[JEFF], SEG_IDS[INTERVIEWER]
        one_sided = self._answer([_reel(1, m[:2]), _reel(2, m[2:4]), _reel(3, [i[0]] + m[4:])])
        balanced = self._answer([_reel(1, m[:2]), _reel(2, j[:2]), _reel(3, [i[1], m[3], j[3]])])
        analysis, fake = self._run([one_sided, balanced], two_person=True)

        self.assertEqual(len(fake.calls), 2, "a one-sided set is selected once more")
        self.assertIn("IMPORTANT: a first attempt at this set gave Speaker 2 only about 0%", fake.calls[1]["messages"][0]["content"])
        self.assertTrue(analysis["two_person"])
        speakers = {SEGMENTS[sid]["speaker"] for reel in analysis["reels"] for sid in reel["segment_ids"]}
        self.assertEqual(speakers, {MELANIE, JEFF}, "both people are in the set and the interviewer is not")
        self.assertEqual([r["lead_speaker"] for r in analysis["reels"]], [str(MELANIE), str(JEFF), "both"])
        self.assertGreater(min(analysis["speaker_balance"]["shares"].values()), 0.35)

    def test_two_person_does_not_retry_a_balanced_set(self):
        m, j = SEG_IDS[MELANIE], SEG_IDS[JEFF]
        balanced = self._answer([_reel(1, m[:2]), _reel(2, j[:2]), _reel(3, [m[3], j[3]])])
        _analysis, fake = self._run([balanced], two_person=True)
        self.assertEqual(len(fake.calls), 1)

    def test_one_person_run_is_unchanged_other_speakers_are_still_dropped(self):
        m, j = SEG_IDS[MELANIE], SEG_IDS[JEFF]
        answer = self._answer([_reel(1, [m[0], j[0], m[1]]), _reel(2, m[2:4]), _reel(3, [j[1], m[4]])])
        analysis, fake = self._run([answer])
        self.assertEqual(len(fake.calls), 1)
        self.assertIn("ONE SPEAKER ONLY", fake.calls[0]["system"])
        speakers = {SEGMENTS[sid]["speaker"] for reel in analysis["reels"] for sid in reel["segment_ids"]}
        self.assertEqual(speakers, {MELANIE})
        self.assertNotIn("two_person", analysis)
        self.assertNotIn("speaker_balance", analysis)


if __name__ == "__main__":
    unittest.main()
