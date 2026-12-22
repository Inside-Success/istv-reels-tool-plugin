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

// ── every track: the whole edit cut into the reel ─────────────────────────────
const EDIT = timeline.normalizeLayout({
  id: "edit-1",
  name: "Edited documentary",
  durationSec: 120,
  videoTracks: [
    { index: 0, clips: [Object.assign(clip("/m/cam.mov", 0, 120, 100), { index: 0 })] },
    { index: 1, clips: [
      Object.assign(clip("/m/broll_kitchen.mov", 10, 16, 3), { index: 0 }),
      Object.assign(clip("/m/photo.jpg", 40, 45, 0), { index: 1 }),
      Object.assign(clip("/m/slowmo.mov", 60, 66, 0, { speed: 0.5 }), { index: 2 }),
    ] },
    { index: 2, clips: [Object.assign(clip("", 11, 14, 0, { name: "Lower third" }), { index: 0 })] },
  ],
  audioTracks: [
    { index: 0, clips: [Object.assign(clip("/m/cam.mov", 0, 120, 100), { index: 0 })] },
    { index: 1, clips: [Object.assign(clip("/m/music.wav", 0, 120, 30), { index: 0 })] },
    { index: 2, clips: [Object.assign(clip("/m/vo.wav", 42, 50, 0), { index: 0 })] },
    { index: 3, muted: true, clips: [Object.assign(clip("/m/scratch.wav", 0, 120, 0), { index: 0 })] },
  ],
});

test("every track under a reel's spans is placed on the reel's clock, on its own track", () => {
  // Two spans: 9s-17s (B-roll and a lower third over the interview) then 41s-44s (a photo and voiceover).
  const out = timeline.everyTrackPieces([{ startSec: 9, endSec: 17 }, { startSec: 41, endSec: 44 }], EDIT);
  assert.deepEqual(out.video, [
    { track: 0, clipIndex: 0, name: "cam.mov", mediaPath: "/m/cam.mov", atSec: 0, srcInSec: 109, srcOutSec: 117 },
    { track: 1, clipIndex: 0, name: "broll_kitchen.mov", mediaPath: "/m/broll_kitchen.mov", atSec: 1, srcInSec: 3, srcOutSec: 9 },
    { track: 2, clipIndex: 0, name: "Lower third", mediaPath: "", atSec: 2, srcInSec: 0, srcOutSec: 3 },
    { track: 0, clipIndex: 0, name: "cam.mov", mediaPath: "/m/cam.mov", atSec: 8, srcInSec: 141, srcOutSec: 144 },
    { track: 1, clipIndex: 1, name: "photo.jpg", mediaPath: "/m/photo.jpg", atSec: 8, srcInSec: 1, srcOutSec: 4 },
  ]);
  assert.deepEqual(out.audio, [
    { track: 0, clipIndex: 0, name: "cam.mov", mediaPath: "/m/cam.mov", atSec: 0, srcInSec: 109, srcOutSec: 117 },
    { track: 1, clipIndex: 0, name: "music.wav", mediaPath: "/m/music.wav", atSec: 0, srcInSec: 39, srcOutSec: 47 },
    { track: 0, clipIndex: 0, name: "cam.mov", mediaPath: "/m/cam.mov", atSec: 8, srcInSec: 141, srcOutSec: 144 },
    { track: 1, clipIndex: 0, name: "music.wav", mediaPath: "/m/music.wav", atSec: 8, srcInSec: 71, srcOutSec: 74 },
    { track: 2, clipIndex: 0, name: "vo.wav", mediaPath: "/m/vo.wav", atSec: 9, srcInSec: 0, srcOutSec: 2 },
  ]);
  // The muted scratch track is left out and said so, once.
  assert.deepEqual(out.skipped, [{ kind: "audio", track: "A4", name: "scratch.wav", reason: "is on a muted track" }]);
});

test("a clip with a speed change is skipped rather than placed at the wrong speed", () => {
  const out = timeline.everyTrackPieces([{ startSec: 60, endSec: 64 }], EDIT);
  assert.equal(out.video.some((p) => p.name === "slowmo.mov"), false);
  assert.deepEqual(out.skipped.filter((s) => s.kind === "video"), [{ kind: "video", track: "V2", name: "slowmo.mov", reason: "has a speed change" }]);
});

// ── viral reels: two cameras ───────────────────────────────────────────────────

const TWO_CAMS = timeline.normalizeLayout({
  id: "s", name: "Rapid fire", durationSec: 1200,
  videoTracks: [
    { index: 0, clips: [clip("/m/ST3_CAM_A_9882.MP4", 0, 1200, 5, { index: 0 })] },
    { index: 1, clips: [clip("/m/ST3_CAM_B_9881.MP4", 0, 1200, 9, { index: 0 })] },
    { index: 2, clips: [clip("/m/logo.png", 100, 110, 0, { index: 0 })] },
  ],
  audioTracks: [
    { index: 0, clips: [clip("/m/ST3_CAM_A_9882.MP4", 0, 1200, 5, { index: 0 })] },
    { index: 1, clips: [clip("/m/ST3_CAM_B_9881.MP4", 0, 1200, 9, { index: 0 })] },
    { index: 2, clips: [clip("/m/mix.wav", 0, 1200, 0, { index: 0 })] },
    { index: 3, clips: [clip("/m/music.wav", 0, 1200, 0, { index: 0 })] },
  ],
});
// A sentence every 4 seconds: seven words, then a full stop and a short breath.
const TALK = Array.from({ length: 2400 }, (_, i) => ({ word: i % 8 === 7 ? "end." : "word", start: i * 0.5, end: i * 0.5 + 0.4 }));
const len = (p) => p.reduce((t, s) => t + s.endSec - s.startSec, 0);

test("two synced cameras are recognised; B-roll and a single camera are not", () => {
  assert.deepEqual(timeline.cameraTracks(TWO_CAMS), [0, 1]);
  assert.deepEqual(timeline.cameraTracks(SESSION), []);
  const flipped = timeline.normalizeLayout({ videoTracks: [
    { index: 0, clips: [clip("/m/CAM_B_1.MP4", 0, 1200)] }, { index: 1, clips: [clip("/m/CAM_A_1.MP4", 0, 1200)] } ], audioTracks: [] });
  assert.deepEqual(timeline.cameraTracks(flipped), [1, 0], "Cam A leads even when it is on V2");
});

test("cameras switch at sentence ends, hold each shot, and keep the reel's length", () => {
  const plan = timeline.cameraPlan([{ startSec: 100, endSec: 160 }], TALK, [0, 1], TWO_CAMS);
  assert.equal(plan[0].camera, 0, "opens on Cam A");
  assert.ok(plan.length >= 4 && plan.length <= 9, "a minute has a few switches, not many: " + plan.length);
  assert.ok(Math.abs(len(plan) - 60) < 0.001);
  plan.forEach((s, i) => {
    assert.ok(s.endSec - s.startSec >= 3.5, "no flash shots");
    if (i) assert.notEqual(s.camera, plan[i - 1].camera);
    if (i) assert.ok(TALK.some((w) => w.word === "end." && s.startSec > w.end - 0.001 && s.startSec < w.end + 0.11), "never mid-sentence");
  });
});

test("a short reel stays on Cam A, and a join is hidden by a switch", () => {
  assert.deepEqual(timeline.cameraPlan([{ startSec: 100, endSec: 109 }], TALK, [0, 1], TWO_CAMS).map((s) => s.camera), [0]);
  const plan = timeline.cameraPlan([{ startSec: 100, endSec: 106 }, { startSec: 130, endSec: 136 }], TALK, [0, 1], TWO_CAMS);
  assert.deepEqual(plan, [{ startSec: 100, endSec: 106, camera: 0 }, { startSec: 130, endSec: 136, camera: 1 }]);
});

test("a camera that was not rolling is never shown", () => {
  const late = timeline.normalizeLayout({ videoTracks: [
    { index: 0, clips: [clip("/m/CAM_A.MP4", 0, 1200)] }, { index: 1, clips: [clip("/m/CAM_B.MP4", 200, 1200)] } ], audioTracks: [] });
  assert.ok(timeline.cameraPlan([{ startSec: 100, endSec: 160 }], TALK, [0, 1], late).every((s) => s.camera === 0));
});

test("the main camera runs underneath, the second is laid only when shown, and the voice plays once", () => {
  const spans = [{ startSec: 100, endSec: 106 }, { startSec: 130, endSec: 136 }];
  const plan = timeline.cameraPlan(spans, TALK, [0, 1], TWO_CAMS);
  const only = timeline.multicamPieces(spans, plan, [0, 1], TWO_CAMS, { audioTrackIndex: 2, wholeEdit: false });
  assert.deepEqual(only.video.map((p) => [p.track, p.atSec, p.srcInSec, p.srcOutSec]), [[0, 0, 105, 111], [0, 6, 135, 141], [1, 6, 139, 145]]);
  assert.deepEqual([...new Set(only.audio.map((p) => p.track))], [2]);
  const whole = timeline.multicamPieces(spans, plan, [0, 1], TWO_CAMS, { audioTrackIndex: 2, wholeEdit: true });
  assert.deepEqual([...new Set(whole.audio.map((p) => p.track))], [2, 3], "music comes along, camera scratch sound does not");
  assert.ok(whole.video.some((p) => p.track === 2), "so do titles");
});

test("every viral cut sits on a whole frame, at any frame rate, with no gap or overlap", () => {
  assert.equal(timeline.exactFps(23.976), 24000 / 1001);
  assert.equal(timeline.exactFps(29.97), 30000 / 1001);
  assert.equal(timeline.exactFps(25), 25);
  assert.equal(timeline.exactFps(24), 24);
  assert.equal(timeline.exactFps(0), 0);
  // How far inside its frame a time sits, in frames: must never be just before a boundary.
  const inside = (t, f) => t * f - Math.floor(t * f);
  [23.976, 24, 25, 29.97, 30, 50, 59.94].forEach((rate) => {
    const f = timeline.exactFps(rate);
    // Late in a long recording, where a rounded 23.976 would already have drifted.
    const cams = timeline.normalizeLayout({
      videoTracks: [0, 1].map((i) => ({ index: i, clips: [clip(`/m/CAM_${"AB"[i]}.MP4`, 0, 7200, 0, { index: 0 })] })),
      audioTracks: [{ index: 0, clips: [clip("/m/mix.wav", 0, 7200, 0, { index: 0 })] }],
    });
    const words = Array.from({ length: 400 }, (_, i) => ({ word: i % 8 === 7 ? "end." : "w", start: 6900 + i * 0.503, end: 6900 + i * 0.503 + 0.4 }));
    const spans = timeline.snapSpans([{ startSec: 6950.1234, endSec: 6990.7777 }, { startSec: 6901.0101, endSec: 6920.4567 }], rate);
    const plan = timeline.cameraPlan(spans, words, [0, 1], cams, rate);
    assert.ok(plan.length > 3);
    const out = timeline.multicamPieces(spans, plan, [0, 1], cams, { audioTrackIndex: 0, wholeEdit: false, fps: rate });
    const frame = (t) => Math.floor(t * f + 1e-6);
    out.video.concat(out.audio).forEach((p) => {
      [p.atSec, p.srcInSec, p.srcOutSec].filter((t) => t > 0).forEach((t) => assert.ok(inside(t, f) < 0.12, `${rate}: ${t}`));
    });
    const main = out.video.filter((p) => p.track === 0);
    let at = 0;
    main.forEach((p) => {
      assert.equal(frame(p.atSec), at, rate + ": the next piece starts on the frame where the last one ended");
      at += frame(p.srcOutSec) - frame(p.srcInSec);
    });
  });
});

test("a third camera is left out, so it can never cover the two that switch", () => {
  const three = timeline.normalizeLayout({
    videoTracks: ["A", "B", "C"].map((l, i) => ({ index: i, clips: [clip(`/m/CAM_${l}.MP4`, 0, 1200, 0, { index: 0 })] })),
    audioTracks: [{ index: 0, clips: [clip("/m/mix.wav", 0, 1200, 0, { index: 0 })] }, { index: 1, clips: [clip("/m/CAM_C.MP4", 0, 1200, 0, { index: 0 })] }],
  });
  assert.deepEqual(timeline.cameraTracks(three), [0, 1]);
  const spans = [{ startSec: 100, endSec: 130 }];
  const out = timeline.multicamPieces(spans, timeline.cameraPlan(spans, TALK, [0, 1], three), [0, 1], three, { audioTrackIndex: 0, wholeEdit: true });
  assert.ok(!out.video.some((p) => p.track === 2) && !out.audio.some((p) => p.track === 1));
});
