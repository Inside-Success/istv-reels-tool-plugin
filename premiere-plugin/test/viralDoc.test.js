"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const viralDoc = require("../js/viralDoc");

test("a viral reel's label is VRL-id-client-question, safe for file names and never over the limit", () => {
  assert.equal(viralDoc.reelLabel({ question_label: "Who checks on him?" }, 7, "Don Legun"), "VRL-07-Don Legun-Who checks on him");
  const long = viralDoc.reelLabel({ question: 'What do the movies get "wrong" about a psychiatric hospital and the people in it?' }, 10, "Don Legun");
  assert.ok(long.length <= viralDoc.MAX_LABEL, long);
  assert.equal(long, "VRL-10-Don Legun-What do the movies get wrong");
  const name = viralDoc.reelLabel({ question_label: 'A/B: "x" <y>|*' }, 3, "Dr. Maria Fernanda de la Cruz Santos: MD");
  assert.ok(name.length <= viralDoc.MAX_LABEL && !/[\\/:*?"<>|]/.test(name), name);
  assert.equal(viralDoc.reelLabel({ title: "Fallback title" }, 1, ""), "VRL-01-Client-Fallback title");
});

test("the question document is a readable .docx with every reel and unused question", () => {
  const buf = viralDoc.questionDoc({
    client: "Don Legun",
    reels: [{ label: "VRL-01-Don Legun-Q & A", question: "Why <this>?", textHook: "Hook", durationSec: 80, startSec: 3725, notes: ["Check it."] }],
    unused: ["What still makes you laugh?"],
  });
  assert.equal(buf.slice(0, 4).toString("latin1"), "PK\x03\x04");
  const text = buf.toString("utf8");
  ["VRL-01-Don Legun-Q &amp; A", "Why &lt;this&gt;?", "1:20", "1:02:05", "Check it.", "What still makes you laugh?"].forEach((s) => assert.ok(text.includes(s), s));
});
