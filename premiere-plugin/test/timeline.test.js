"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const timeline = require("../js/timeline");

const clip = (mediaPath, startSec, endSec, inSec = 0, extra = {}) =>
  Object.assign({ name: mediaPath.split("/").pop(), mediaPath, startSec, endSec, inSec, outSec: inSec + (endSec - startSec) }, extra);

// Two camera files back to back on V1; each is dual-mono (lav on ch1 -> A1,
// room mic on ch2 -> A2); a separate recorder file runs under everything on A3.
const SESSION = timeline.normalizeLayout({
  id: "seq-1",
  name: "Maya Q&A",
  durationSec: 3600,
  videoTracks: [
    { index: 0, clips: [clip("/m/camA_01.mov", 0, 1800, 10), clip("/m/camA_02.mov", 1800, 3600, 0)] },
    { index: 1, clips: [clip("/m/logo.png", 0, 5)] },
  ],
  audioTracks: [
    { index: 0, name: "Audio 1", clips: [clip("/m/camA_01.mov", 0, 1800, 10), clip("/m/camA_02.mov", 1800, 3600, 0)] },
    { index: 1, name: "Audio 2", clips: [clip("/m/camA_01.mov", 0, 1800, 10), clip("/m/camA_02.mov", 1800, 3600, 0)] },
    { index: 2, name: "Audio 3", clips: [clip("/m/recorder.wav", 0, 3600, 42.5)] },
    { index: 3, name: "Audio 4", clips: [] },
  ],
});

test("the picture track is the one covering the timeline, not a short overlay", () => {
  assert.equal(timeline.pictureTrackIndex(SESSION), 0);
  assert.equal(timeline.primaryPicturePath(SESSION), "/m/camA_01.mov");
});

test("audio tracks are summarised for the picker and the fullest is preselected", () => {
  const rows = timeline.audioTrackSummaries(SESSION);
  assert.deepEqual(rows.map((r) => r.label), ["A1", "A2", "A3", "A4"]);
  assert.equal(rows[0].coveredSec, 3600);
  assert.deepEqual(rows[2].files, ["recorder.wav"]);
  assert.equal(rows[3].clipCount, 0);
  assert.equal(timeline.defaultAudioTrack(SESSION), 0); // lowest index wins a tie
});

test("a clip laid on two tracks is read one channel per track; a lone clip is read whole", () => {
  const a1 = timeline.audioPlan(SESSION, 0);
  const a2 = timeline.audioPlan(SESSION, 1);
  const a3 = timeline.audioPlan(SESSION, 2);
  assert.deepEqual(a1.items.map((i) => i.channelRank), [0, 0]);
  assert.deepEqual(a2.items.map((i) => i.channelRank), [1, 1]);
  assert.deepEqual(a3.items.map((i) => i.channelRank), [null]);
  assert.match(timeline.describePlan(a2), /channel 2 of camA_01\.mov/);
  assert.match(timeline.describePlan(a3), /all channels of recorder\.wav/);
});

test("the audio plan keeps each clip's source offset and timeline position", () => {
  const plan = timeline.audioPlan(SESSION, 0);
  assert.equal(plan.error, "");
  assert.deepEqual(
    plan.items.map((i) => [i.mediaPath, i.inSec, i.durSec, i.delaySec]),
    [["/m/camA_01.mov", 10, 1800, 0], ["/m/camA_02.mov", 0, 1800, 1800]]
  );
  assert.equal(plan.durationSec, 3600);
});

test("an empty track, a missing track and unreadable clips are explained", () => {
  assert.match(timeline.audioPlan(SESSION, 3).error, /A4 is empty/);
  assert.match(timeline.audioPlan(SESSION, 9).error, /does not exist/);
  const nested = timeline.normalizeLayout({
    audioTracks: [{ index: 0, clips: [clip("", 0, 60, 0, { name: "Nested 01", isSequence: true })] }],
    videoTracks: [],
  });
  const plan = timeline.audioPlan(nested, 0);
  assert.match(plan.error, /Nested 01 a nested sequence/);
  const sped = timeline.normalizeLayout({
    audioTracks: [{ index: 0, clips: [clip("/m/a.mov", 0, 60, 0, { speed: 2 }), clip("/m/b.mov", 60, 120)] }],
    videoTracks: [],
  });
  const p2 = timeline.audioPlan(sped, 0);
  assert.equal(p2.items.length, 1);
  assert.deepEqual(p2.skipped, [{ name: "a.mov", reason: "has a speed change" }]);
});

test("a reel span maps to source time in the file under it", () => {
  const { pieces, lostSec } = timeline.mapSpans([{ startSec: 100, endSec: 130, role: "HOOK" }], SESSION, { audioTrackIndex: 0 });
  assert.equal(lostSec, 0);
  assert.deepEqual(pieces, [{
    role: "HOOK", seqStartSec: 100, seqEndSec: 130,
    sourcePath: "/m/camA_01.mov", srcStartSec: 110, srcEndSec: 140, audio: null,
  }]);
});

test("a span that crosses a file boundary becomes one piece per file, same total length", () => {
  const { pieces, lostSec } = timeline.mapSpans([{ startSec: 1790, endSec: 1815, role: "BODY" }], SESSION, { audioTrackIndex: 0 });
  assert.equal(lostSec, 0);
  assert.deepEqual(pieces.map((p) => [p.sourcePath, p.srcStartSec, p.srcEndSec]), [
    ["/m/camA_01.mov", 1800, 1810],
    ["/m/camA_02.mov", 0, 15],
  ]);
  const total = pieces.reduce((t, p) => t + (p.seqEndSec - p.seqStartSec), 0);
  assert.equal(total, 25);
});

test("audio from a separate recorder file is located for the same stretch", () => {
  const { pieces } = timeline.mapSpans([{ startSec: 100, endSec: 130 }], SESSION, { audioTrackIndex: 2 });
  assert.deepEqual(pieces[0].audio, { sourcePath: "/m/recorder.wav", startSec: 142.5, endSec: 172.5 });
});

test("a stretch with no picture under it is dropped and reported", () => {
  const gappy = timeline.normalizeLayout({
    videoTracks: [{ index: 0, clips: [clip("/m/a.mov", 0, 50), clip("/m/b.mov", 60, 120)] }],
    audioTracks: [{ index: 0, clips: [clip("/m/rec.wav", 0, 120)] }],
  });
  const { pieces, lostSec } = timeline.mapSpans([{ startSec: 45, endSec: 65 }], gappy, { audioTrackIndex: 0 });
  assert.equal(pieces.length, 2);
  assert.equal(lostSec, 10);
});

test("the transcript cache key follows the track's layout and files", () => {
  const stat = () => ({ size: 100, mtimeMs: 5 });
  const a1 = timeline.planFingerprint(timeline.audioPlan(SESSION, 0), stat);
  const a2 = timeline.planFingerprint(timeline.audioPlan(SESSION, 1), stat);
  assert.notEqual(a1, a2); // different channel
  assert.equal(a1, timeline.planFingerprint(timeline.audioPlan(SESSION, 0), stat));
  assert.notEqual(a1, timeline.planFingerprint(timeline.audioPlan(SESSION, 0), () => ({ size: 101, mtimeMs: 5 })));
});

test("caption timing joins pieces that touch, so a word across a file change is shown once", () => {
  const { pieces } = timeline.mapSpans(
    [{ startSec: 1790, endSec: 1815, role: "HOOK" }, { startSec: 2000, endSec: 2010, role: "PAYOFF" }],
    SESSION, { audioTrackIndex: 0 }
  );
  assert.equal(pieces.length, 3);
  assert.deepEqual(timeline.captionSegments(pieces), [
    { startSec: 1790, endSec: 1815, role: "HOOK" },
    { startSec: 2000, endSec: 2010, role: "PAYOFF" },
  ]);
});
