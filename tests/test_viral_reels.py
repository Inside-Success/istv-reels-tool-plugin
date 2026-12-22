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
        self.assertIn("That list is fixed: do not add, drop, merge or reword a question", system)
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
        self.assertNotIn("That list is fixed", system)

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

    def test_viral_reels_run_is_marked(self):
        analysis, fake = self._shoot([{"questions": [self._q(0)]}, {"questions": [self._q(0)]}, {"reels": [self._r(0)]}, {"fixes": []}, {"reels": []}], 1)
        self.assertTrue(analysis["viral_reels"])
        self.assertIn("Viral Reels Shoot", fake.calls[2]["system"])
        self.assertIn('id=1 asked: "What about topic0 then?" | answers: [1]-[1]', fake.calls[2]["messages"][0]["content"])

    def test_no_question_in_the_recording_is_an_error_not_an_empty_set(self):
        with self.assertRaises(ValueError):
            self._shoot([{"questions": []}, {"questions": []}], 1)

    @staticmethod
    def _qa(count):
        """Interviewer (1) asks, client (0) answers: segments 0,1 / 2,3 / ..."""
        lines = []
        for n in range(count):
            words = " ".join(hashlib.md5(f"{n}-{k}".encode()).hexdigest()[:6] for k in range(8))
            lines += [(1, f"Um so what about topic{n} then?", 1.0), (0, words + ".", 2.0)]
        return _talk(*lines)

    def _shoot(self, answers, count):
        words, _ = self._qa(count)
        fake = _FakeClient([json.dumps(a) for a in answers])
        originals = (analyzer.Anthropic, analyzer._extract_brand_story, analyzer._identify_main_speaker)
        analyzer.Anthropic = lambda api_key=None: fake
        analyzer._extract_brand_story = lambda *a, **k: {}
        analyzer._identify_main_speaker = lambda segments: 0
        try:
            return analyzer.analyze_with_claude({"words": words, "duration": 9000.0}, "m", "key", num_reels=10, viral_reels=True), fake
        finally:
            analyzer.Anthropic, analyzer._extract_brand_story, analyzer._identify_main_speaker = originals

    @staticmethod
    def _q(n, **extra):
        return {
            "id": n + 1, "question_segment_ids": [2 * n], "question_quote": f"what about topic{n} then?", "short_quote": f"topic{n}",
            "takes": [{"first_segment_id": 2 * n + 1, "last_segment_id": 2 * n + 1}], **extra,
        }

    @staticmethod
    def _r(n, **extra):
        return {"rank": n + 1, "score": 90 - n, "question_id": n + 1, "segment_ids": [2 * n + 1], "title": "t", **extra}

    def test_every_answered_question_gets_a_reel_however_many(self):
        for count in (12, 35, 60):
            analysis, _fake = self._shoot([
                {"questions": [self._q(n) for n in range(count)]}, {"questions": [self._q(n) for n in range(count)]},
                {"reels": [self._r(n) for n in range(count)]}, {"fixes": []}, {"reels": []},
            ], count)
            self.assertEqual(len(analysis["reels"]), count)
            self.assertEqual([r["id"] for r in analysis["reels"]], list(range(1, count + 1)))
            self.assertEqual(analysis["reels"][0]["question"], "What about topic0 then?")

    def test_a_missed_follow_up_is_found_on_the_second_look(self):
        analysis, fake = self._shoot([
            {"questions": [self._q(0), self._q(2)]},           # misses the middle question
            {"questions": [self._q(0), self._q(1), self._q(2)]},
            {"reels": [self._r(0), self._r(1), self._r(2)]},
            {"fixes": []}, {"reels": []},
        ], 3)
        self.assertIn('[2] "Um so what about topic1 then?"', fake.calls[1]["messages"][0]["content"])
        self.assertEqual(sorted(q["question"] for q in analysis["questions"]), [f"What about topic{n} then?" for n in range(3)])

    def test_a_question_left_out_without_a_reason_is_asked_for_again(self):
        asked = {"questions": [self._q(0), self._q(1), self._q(2, skip_reason="He refused to answer"), self._q(3)]}
        analysis, fake = self._shoot([
            asked, asked,
            {"reels": [self._r(0)]},
            {"questions": [{"id": 4, "skip_reason": "Every take breaks off"}], "reels": [self._r(1), self._r(0), self._r(3)]},
            {"fixes": []}, {"reels": []},
        ], 4)
        self.assertEqual(sorted(r["question_id"] for r in analysis["reels"]), [1, 2])
        self.assertTrue(fake.calls[3]["messages"][0]["content"].endswith("ONLY for these ids: 2, 4"))
        self.assertEqual([q["skip_reason"] for q in analysis["questions"]], ["", "", "He refused to answer", "Every take breaks off"])

    def test_a_skipped_question_never_becomes_a_reel(self):
        asked = {"questions": [self._q(0, skip_reason="Private talk before the interview"), self._q(1)]}
        analysis, _ = self._shoot([asked, asked, {"reels": [self._r(0), self._r(1)]}, {"fixes": []}, {"reels": []}], 2)
        self.assertEqual([r["question_id"] for r in analysis["reels"]], [2])

    def test_camera_b_is_added_last_and_a_failure_leaves_the_reels_on_a(self):
        asked = {"questions": [self._q(0)]}
        analysis, fake = self._shoot([asked, asked, {"reels": [self._r(0)]}, {"fixes": []}, {"reels": "junk"}], 1)
        self.assertIn("CAMERA B is a close shot", fake.calls[4]["system"])
        self.assertEqual([c["camera"] for c in analysis["reels"][0]["camera_cues"]], ["A"])

    def test_the_final_listen_can_fix_a_reel_and_cannot_break_the_run(self):
        first = [{"questions": [self._q(0)]}, {"questions": [self._q(0)]}, {"reels": [self._r(0)]}]
        opening = analyzer.build_sentence_segments(self._qa(1)[0])[1]["text"].split()[0]
        fixed, fake = self._shoot(first + [{"fixes": [{"question_id": 1, "segment_ids": [1], "trims": [{"segment_id": 1, "remove": opening}]}, {"question_id": 9, "segment_ids": [1]}, "junk"]}, {"reels": []}], 1)
        self.assertIn("heard: [1] " + opening, fake.calls[3]["messages"][0]["content"])
        self.assertFalse(fixed["reels"][0]["transcript_excerpt"].startswith(opening))
        kept, _ = self._shoot(first + [{"fixes": [{"question_id": 1, "segment_ids": [0]}]}, {"reels": []}], 1)  # the interviewer's line: refused
        self.assertTrue(kept["reels"][0]["transcript_excerpt"].startswith(opening))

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


def _known(questions):
    return [{"question": "", "short": "", "segment_ids": [], "skip_reason": "", **q, "takes": [(t["first_segment_id"], t["last_segment_id"]) for t in q["takes"]]} for q in questions]


def _cut(words, segments, ids, questions=(), **reel):
    reel = {"segment_ids": list(ids), "order_mode": "chronological", **reel}
    ok = viral_reels.cut_reel(reel, words, segments, _known(questions), allowed_speakers={0})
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
            {"id": 1, "question": "Should I ask again?", "short": "Should I ask again", "takes": [{"first_segment_id": 1, "last_segment_id": 1}]},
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

    def test_a_pause_stays_unless_it_was_marked(self):
        words, segs = _talk((0, "The laugh was real for me.", 1.5), (0, "But so was the depression.", 1.0))
        kept = _cut(words, segs, [0, 1])
        self.assertEqual(len(kept["editor_cut_sheet"]), 1)
        self.assertIn("(pause 1.", kept["script"])
        cut = _cut(words, segs, [0, 1], tighten_after=[0])
        self.assertEqual(len(cut["editor_cut_sheet"]), 2)
        self.assertLess(cut["duration_seconds"], kept["duration_seconds"] - 0.8)
        self.assertEqual(cut["transcript_excerpt"], kept["transcript_excerpt"])

    def test_a_very_long_kept_pause_is_pointed_out(self):
        words, segs = _talk((0, "He was gone after that night.", 3.5), (0, "I never said goodbye to him.", 1.0))
        self.assertTrue(any("pause was kept" in n for n in _cut(words, segs, [0, 1])["review_notes"]))
        self.assertEqual(_cut(words, segs, [0, 1], tighten_after=[0])["review_notes"], [])

    def test_an_um_in_the_middle_is_left_alone_but_not_beside_a_cut(self):
        words, segs = _talk((0, "I am a fellow patient um and I can explain it.", 1.0))
        same = _cut(words, segs, [0], trims=[{"segment_id": 0, "remove": "um"}])
        self.assertIn("patient um and", same["transcript_excerpt"])
        self.assertEqual(len(same["editor_cut_sheet"]), 1)
        words, segs = _talk((0, "Do not pester me at all.", 1.0), (0, "Sorry where was I going with that.", 1.0), (0, "Um take advantage of those good days.", 1.0))
        self.assertEqual(_cut(words, segs, [0, 2])["transcript_excerpt"], "Do not pester me at all. take advantage of those good days.")

    STORY = [
        (0, "She gives me space and that is what helps.", 1.0),          # 0 explains
        (0, "You have to know when to push a person.", 1.0),              # 1 advice
        (0, "When I was locked in my house for", 0.8),                    # 2 memory, split at a breath
        (0, "two whole months she never came to my door.", 1.0),         # 3 ...same sentence
        (0, "So wait until they are ready to go out.", 1.0),              # 4 advice
        (0, "They will come back in their own time.", 1.0),               # 5 advice
    ]

    def _cams(self, *shots, lines=None, ids=None):
        words, segs = _talk(*(lines or self.STORY))
        reel = _cut(words, segs, ids if ids is not None else range(len(segs)), b_shots=[{"first_segment_id": a, "last_segment_id": b, "reason": why} for a, b, why in shots])
        return [(c["camera"], next((s["id"] for s in segs if s["end"] > c["time"]), None)) for c in reel["camera_cues"]]

    def test_camera_b_is_a_part_so_the_reel_always_comes_back(self):
        self.assertEqual(self._cams((2, 3, "memory")), [("A", 0), ("B", 2), ("A", 4)])

    def test_camera_changes_only_where_a_sentence_starts(self):
        # Asked for the second half of a sentence, or half of it: takes the whole sentence.
        self.assertEqual(self._cams((3, 3, "memory")), [("A", 0), ("B", 2), ("A", 4)])
        self.assertEqual(self._cams((2, 2, "memory")), [("A", 0), ("B", 2), ("A", 4)])

    def test_the_quoted_words_pick_the_sentence_inside_a_long_segment(self):
        words = "He says he has seen it all before now. And she sits up and she says you got no idea at all what I am going through here. That is the same with depression for every one of us.".split()
        words = [{"index": k, "word": w, "start": 10 + k * 0.35, "end": 10.3 + k * 0.35, "speaker": 0} for k, w in enumerate(["It", "is", "a", "long", "story", "but", "it", "is", "true."] + words)]
        segs = [{"id": 0, "start": 10.0, "end": words[-1]["end"], "text": "", "word_start_index": 0, "word_end_index": len(words) - 1, "speaker": 0}]
        cues = _cut(words, segs, [0], b_shots=[{"first_segment_id": 0, "last_segment_id": 0, "reason": "hardest_line", "first_words": "she sits up", "last_words": "going through here."}])["camera_cues"]
        said = [next(w["word"] for w in words if w["end"] > c["time"]) for c in cues]
        self.assertEqual([(c["camera"], w) for c, w in zip(cues, said)], [("A", "It"), ("B", "And"), ("A", "That")])

    def test_camera_b_needs_a_known_reason_and_never_opens(self):
        self.assertEqual(self._cams((2, 3, "variety"), (0, 0, "feeling"), (90, 91, "memory")), [("A", 0)])

    def test_a_shot_that_covers_a_cut_starts_on_the_cut(self):
        self.assertEqual(self._cams((0, 5, "covers_cut")), [("A", 0)], "no cut, nothing to cover")
        self.assertEqual(self._cams((4, 4, "covers_cut"), ids=[0, 1, 4, 5]), [("A", 0), ("B", 4), ("A", 5)])

    def test_the_restarts_heard_in_the_last_batch_are_gone(self):
        for said, heard in (
            ("Give me one cla- if you can give me one class period I would teach it.", "if you can give me one class period I would teach it."),
            ("Give me one, if you can give me one class period I would teach it.", "if you can give me one class period I would teach it."),
            ("There was a, there was a lady that I met in the hospital.", "there was a lady that I met in the hospital."),
            ("When depression, when, when a trigger hits you I tend to withdraw.", "when a trigger hits you I tend to withdraw."),
            ("The laugh was real. The laugh was real is not a good statement.", "The laugh was real is not a good statement."),
        ):
            words, segs = _talk((0, said, 1.0))
            self.assertEqual(_cut(words, segs, range(len(segs)))["transcript_excerpt"].lower(), heard.lower())
        for fine in ("People will listen to people that have suffered.", "What looks like laziness is somebody fighting to exist.", "I was alone. I was tired and nobody came."):
            words, segs = _talk((0, fine, 1.0))
            self.assertEqual(_cut(words, segs, range(len(segs)))["transcript_excerpt"], fine)

    def test_a_reel_never_starts_or_ends_in_the_middle_of_a_sentence(self):
        words, segs = _talk((1, "Who checks on him?", 1.0), (0, "Who checks on a", 0.7), (0, "person with depression should be anybody close to", 0.7), (0, "the individual every day.", 1.0))
        self.assertEqual(_cut(words, segs, [2])["transcript_excerpt"], "Who checks on a person with depression should be anybody close to the individual every day.")

    def test_hook_pull_keeps_the_playback_order(self):
        words, segs = _talk((0, "The setup comes first in the room.", 1.0), (0, "The strongest line comes last.", 1.0))
        reel = _cut(words, segs, [1, 0], order_mode="hook_pull")
        starts = [r["start_time_seconds"] for r in sorted(reel["editor_cut_sheet"], key=lambda r: r["order"])]
        self.assertGreater(starts[0], starts[1])

    def test_suicide_without_a_help_line_is_flagged(self):
        words, segs = _talk((0, "They go home that evening and take their life.", 1.0), (0, "If you feel suicidal call 988 right now.", 1.0))
        self.assertTrue(any("988" in n for n in _cut(words, segs, [0])["review_notes"]))
        self.assertEqual(_cut(words, segs, [1])["review_notes"], [])

    def test_a_question_is_only_ever_the_interviewers_words(self):
        _words_, segs = _talk((1, "Okay. Um, should I ask again? My friend said no.", 1.0), (0, "People listen to those who suffered.", 1.0))
        by_id = {s["id"]: s for s in segs}
        def one(**row):
            got = viral_reels.normalize_questions([{"id": 1, "takes": [], **row}], by_id)
            return got[0] if got else None
        exact = one(question_segment_ids=[0], question_quote="should i ask again my friend said no", short_quote="Should I ask again?")
        self.assertEqual((exact["question"], exact["short"]), ("Should I ask again? My friend said no.", "Should I ask again?"))
        reworded = one(question_segment_ids=[0], question_quote="How often should you invite a depressed friend?", short_quote="Inviting a friend")
        self.assertEqual(reworded["question"], "Okay. should I ask again? My friend said no.", "reworded: falls back to what was really said")
        self.assertIsNone(one(question_segment_ids=[], question_quote="Why listen to those who suffered?"), "made up: dropped")

    def test_a_question_is_complete_with_only_his_words(self):
        _w, segs = _talk((1, "This one kind of relates to your story. So you retire on Friday.", 0.8), (0, "Yeah.", 0.8), (1, "Who are you when you wake up on Monday?", 1.0), (0, "There is grief there for a while.", 1.0))
        by_id = {s["id"]: s for s in segs}
        asked = [s["id"] for s in segs if s["speaker"] == 1]
        answer = segs[-1]["id"]
        q = viral_reels.normalize_questions([{"id": 1, "question_segment_ids": asked, "takes": [{"first_segment_id": 0, "last_segment_id": answer}],
            "question_quote": "you retire on Friday who are you when you wake up on Monday", "short_quote": "Who are you when you wake up on Monday?"}], by_id)[0]
        self.assertEqual(q["question"], "You retire on Friday. Who are you when you wake up on Monday?")
        self.assertEqual(q["short"], "Who are you when you wake up on Monday?")
        self.assertGreaterEqual(q["takes"][0][0], min(asked))

    def test_one_reel_per_question(self):
        reels = [{"n": 1, "question_id": 5, "score": 70}, {"n": 2, "question_id": 5, "score": 90}, {"n": 3, "question_id": None}]
        self.assertEqual([r["n"] for r in viral_reels.one_reel_per_question(reels)], [2, 3])


if __name__ == "__main__":
    unittest.main()
