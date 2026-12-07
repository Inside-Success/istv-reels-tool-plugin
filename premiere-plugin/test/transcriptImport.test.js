"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTranscript, durationWarning } = require("../js/transcriptImport");

test("reads this tool's own transcript unchanged in substance", () => {
  const src = { words: [
    { index: 0, word: "Hello.", start: 0.5, end: 0.9, speaker: 1 },
    { index: 1, word: "Hi", start: 1.2, end: 1.4, speaker: 0 },
  ], duration: 1.4 };
  const { transcript, format } = parseTranscript(JSON.stringify(src), { fileName: "t.json" });
  assert.equal(format, "ISTV Reel Tool transcript");
  assert.deepEqual(transcript.words.map((w) => [w.index, w.word, w.start, w.end, w.speaker]), [
    [0, "Hello.", 0.5, 0.9, 1], [1, "Hi", 1.2, 1.4, 0],
  ]);
  assert.equal(transcript.word_count, 2);
  assert.equal(transcript.duration, 1.4);
});

test("reads Rev.ai JSON: punctuation joins the word before it, non-speech tags are dropped", () => {
  const rev = { monologues: [
    { speaker: 0, elements: [
      { type: "text", value: "So", ts: 1.0, end_ts: 1.2, confidence: 0.9 },
      { type: "punct", value: " " },
      { type: "text", value: "yes", ts: 1.3, end_ts: 1.6 },
      { type: "punct", value: "." },
      { type: "text", value: "<laugh>", ts: 1.7, end_ts: 1.9 },
    ] },
    { speaker: 1, elements: [{ type: "text", value: "Great", ts: 2.5, end_ts: 2.9 }] },
  ] };
  const { transcript, format } = parseTranscript(JSON.stringify(rev));
  assert.equal(format, "Rev.ai JSON");
  assert.deepEqual(transcript.words.map((w) => [w.word, w.speaker]), [["So", 0], ["yes.", 0], ["Great", 1]]);
});

test("reads segment/word JSON with start+duration and named speakers (Premiere-style)", () => {
  const pr = {
    speakers: [{ id: "abc-1", name: "Speaker 1" }, { id: "abc-2", name: "Speaker 2" }],
    segments: [
      { speaker: "abc-1", start: 0, duration: 2, words: [
        { text: "What", start: 0.1, duration: 0.2, type: "word" },
        { text: "now", start: 0.4, duration: 0.3, type: "word" },
        { text: "?", start: 0.7, duration: 0, type: "punctuation" },
      ] },
      { speaker: "abc-2", start: 2, duration: 1, words: [{ text: "Sleep", start: 2.0, duration: 0.5, type: "word" }] },
    ],
  };
  const { transcript } = parseTranscript(JSON.stringify(pr), { fileName: "seq.json" });
  assert.deepEqual(transcript.words.map((w) => [w.word, w.start, Math.round(w.end * 100) / 100, w.speaker]), [
    ["What", 0.1, 0.3, 0], ["now?", 0.4, 0.7, 0], ["Sleep", 2.0, 2.5, 1],
  ]);
});

test("reads Whisper-style segments with word/start/end and fills a missing end", () => {
  const wh = { segments: [{ words: [{ word: " Hello", start: 0.0, end: 0.4 }, { word: " there", start: 0.5 }] }] };
  const { transcript } = parseTranscript(JSON.stringify(wh));
  assert.equal(transcript.words[0].word, "Hello");
  assert.ok(transcript.words[1].end > transcript.words[1].start);
});

test("refuses files without word times, with a reason the editor can act on", () => {
  assert.throws(() => parseTranscript("1\n00:00:01,000 --> 00:00:02,000\nHello\n", { fileName: "a.srt" }), /time whole lines/);
  assert.throws(() => parseTranscript("WEBVTT\n\n00:01.000 --> 00:02.000\nHi"), /time whole lines/);
  assert.throws(() => parseTranscript("Just some text."), /not JSON/);
  assert.throws(() => parseTranscript(JSON.stringify({ segments: [{ start: 0, end: 2, text: "Hello there" }] })), /no per-word times/);
  assert.throws(() => parseTranscript(JSON.stringify({ foo: 1 })), /Could not recognise/);
  assert.throws(() => parseTranscript(JSON.stringify({ words: [] })), /No timed words/);
  assert.throws(() => parseTranscript("  "), /empty/);
});

test("warns when the transcript does not fit the sequence", () => {
  assert.equal(durationWarning({ duration: 598 }, 600), "");
  assert.match(durationWarning({ duration: 900 }, 600), /different sequence/);
  assert.match(durationWarning({ duration: 100 }, 600), /well before the end/);
  assert.equal(durationWarning({ duration: 100 }, 0), "");
});
