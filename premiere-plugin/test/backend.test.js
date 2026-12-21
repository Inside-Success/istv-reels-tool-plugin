"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const backend = require("../js/backend");

test("hasTranscriptWords rejects missing and empty transcripts", () => {
  assert.equal(backend.hasTranscriptWords(null), false);
  assert.equal(backend.hasTranscriptWords({}), false);
  assert.equal(backend.hasTranscriptWords({ words: [] }), false);
  assert.equal(backend.hasTranscriptWords({ words: "not-an-array" }), false);
});

test("hasTranscriptWords accepts a populated Rev.ai transcript", () => {
  assert.equal(backend.hasTranscriptWords({ words: [{ word: "hello", start: 0, end: 0.4 }] }), true);
});

test("the select body is unchanged for a one-person documentary", () => {
  const transcript = { words: [{ word: "hi", start: 0, end: 0.2 }] };
  assert.deepEqual(backend.buildSelectBody(transcript, "Jane Doe", 10), { transcript, name: "Jane Doe", num_reels: 10 });
  assert.deepEqual(backend.buildSelectBody(transcript, "Jane Doe", 10, { twoPerson: false }), { transcript, name: "Jane Doe", num_reels: 10 });
});

test("the select body asks for both people when Two-person documentary is ticked", () => {
  const transcript = { words: [{ word: "hi", start: 0, end: 0.2 }] };
  assert.deepEqual(backend.buildSelectBody(transcript, "Melanie and Jeff", 10, { twoPerson: true }), {
    transcript,
    name: "Melanie and Jeff",
    num_reels: 10,
    two_person: true,
  });
});

test("the select body asks for good takes only from the New viral reels button", () => {
  const transcript = { words: [{ word: "hi", start: 0, end: 0.2 }] };
  assert.deepEqual(backend.buildSelectBody(transcript, "Jane Doe", 10, { goodTakes: true }), {
    transcript,
    name: "Jane Doe",
    num_reels: 10,
    good_takes: true,
  });
  assert.deepEqual(backend.buildSelectBody(transcript, "Jane Doe", 10, { goodTakes: false }), { transcript, name: "Jane Doe", num_reels: 10 });
});

test("selectReels rejects an empty transcript before making a request", async () => {
  await assert.rejects(
    backend.selectReels({ words: [] }, "", 10),
    /Transcription returned no spoken words/
  );
});
