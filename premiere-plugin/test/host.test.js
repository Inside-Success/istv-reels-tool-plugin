"use strict";

/**
 * jsx/host.jsx run against a stand-in for Premiere's scripting objects.
 *
 * This checks the host script's own logic: what it reads from a sequence, and
 * which file and in/out it places for each reel span. It cannot check that
 * Premiere's real API behaves as the stand-in does; that needs Premiere.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const TICKS = 254016000000;

function coll(items, countName) {
  const c = {};
  items.forEach((it, i) => (c[i] = it));
  Object.defineProperty(c, countName, { get: () => items.length });
  c._items = items;
  return c;
}

function fakeItem(name, mediaPath, extra) {
  return Object.assign({
    name,
    type: 1,
    getMediaPath: () => mediaPath,
    setInPoint(t) { this._in = t.seconds; },
    setOutPoint(t) { this._out = t.seconds; },
    getFootageInterpretation: () => ({ frameRate: 23.976 }),
  }, extra || {});
}

function fakeClip(item, startSec, endSec, inSec, extra) {
  return Object.assign({
    name: item ? item.name : "Graphic",
    projectItem: item,
    start: { seconds: startSec },
    end: { seconds: endSec },
    inPoint: { seconds: inSec },
    outPoint: { seconds: inSec + (endSec - startSec) },
    duration: { seconds: endSec - startSec },
    components: coll([], "numItems"),
  }, extra || {});
}

function fakeTrack(name, clips, log, label) {
  const items = clips.slice();
  const place = (how) => (item, time) => {
    log.push({ track: label, how, file: item.getMediaPath(), at: time.seconds, in: item._in, out: item._out });
    items.push(fakeClip(item, time.seconds, time.seconds + (item._out - item._in), item._in));
  };
  return { name, clips: coll(items, "numItems"), isMuted: () => false, insertClip: place("insert"), overwriteClip: place("overwrite") };
}

function fakeSequence(id, name, durationSec, video, audio, log) {
  return {
    sequenceID: id,
    name,
    end: String(durationSec * TICKS),
    videoTracks: coll(video.map((c, i) => fakeTrack("Video " + (i + 1), c, log, "V" + (i + 1))), "numTracks"),
    audioTracks: coll(audio.map((c, i) => fakeTrack("Audio " + (i + 1), c, log, "A" + (i + 1))), "numTracks"),
    getSettings: () => ({}),
    setSettings: () => {},
    markers: { createMarker: () => ({}) },
    projectItem: { moveBin: () => {} },
  };
}

function loadHost() {
  const log = [];
  const camA1 = fakeItem("camA_01.mov", "/m/camA_01.mov");
  const camA2 = fakeItem("camA_02.mov", "/m/camA_02.mov");
  const recorder = fakeItem("recorder.wav", "/m/recorder.wav");
  const nested = fakeItem("Nested 01", "", { isSequence: () => true });
  const session = fakeSequence("seq-1", "Maya Q&A", 3600,
    [[fakeClip(camA1, 0, 1800, 10), fakeClip(camA2, 1800, 3600, 0)], [fakeClip(null, 0, 5, 0)]],
    [
      [fakeClip(camA1, 0, 1800, 10), fakeClip(camA2, 1800, 3600, 0)],
      [fakeClip(recorder, 0, 3600, 42.5, { getSpeed: () => 1 })],
      [fakeClip(nested, 0, 60, 0), fakeClip(camA1, 60, 120, 0, { getSpeed: () => 200, disabled: true })],
    ], log);
  const builtReel = fakeSequence("seq-2", "Reel 01 - Something", 30, [[]], [[]], log);
  const sequences = [session, builtReel];
  const rootItems = [camA1, camA2, recorder, nested];
  const project = {
    rootItem: { children: coll(rootItems, "numItems"), createBin: (name) => ({ name, type: 2, children: coll([], "numItems") }) },
    sequences: coll(sequences, "numSequences"),
    activeSequence: session,
    importFiles: () => {},
    createNewSequence(name) {
      const seq = fakeSequence("new-" + sequences.length, name, 0, [[]], [[], [], []], log);
      sequences.push(seq);
      project.activeSequence = seq;
      return seq;
    },
  };
  const sandbox = {
    app: { project, enableQE() {}, version: "25.0", appName: "Premiere Pro" },
    qe: { project: { newSequence: (name) => project.createNewSequence(name) } },
    ProjectItemType: { BIN: 2, CLIP: 1 },
    Time: function Time() { this.seconds = 0; this.ticks = "0"; },
    ISTV_Captions: { apply: () => ({ mode: "karaoke", count: 0 }) },
    $: { writeln() {} },
    Folder: { temp: { fsName: os.tmpdir() } },
    File: function File() { this.open = () => true; this.write = () => {}; this.close = () => {}; },
    JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "jsx", "host.jsx"), "utf8"), sandbox);
  return { ISTV: sandbox.ISTV, log, project };
}

const call = (ISTV, fn, arg) => JSON.parse(arg === undefined ? ISTV[fn]() : ISTV[fn](JSON.stringify(arg)));

test("listSequences returns every sequence and flags the active one", () => {
  const { ISTV } = loadHost();
  const res = call(ISTV, "listSequences");
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.sequences.map((s) => [s.id, s.name, s.active, s.durationSec]), [
    ["seq-1", "Maya Q&A", true, 3600],
    ["seq-2", "Reel 01 - Something", false, 30],
  ]);
});

test("getSequenceLayout reports each track's clips with timeline and source times", () => {
  const { ISTV } = loadHost();
  const res = call(ISTV, "getSequenceLayout", { sequenceId: "seq-1" });
  assert.equal(res.ok, true);
  const d = res.data;
  assert.equal(d.name, "Maya Q&A");
  assert.equal(d.durationSec, 3600);
  assert.equal(d.videoTracks.length, 2);
  assert.equal(d.audioTracks.length, 3);
  assert.deepEqual(d.videoTracks[0].clips[0], {
    name: "camA_01.mov", mediaPath: "/m/camA_01.mov", isSequence: false, speed: 1, disabled: false,
    startSec: 0, endSec: 1800, inSec: 10, outSec: 1810, index: 0,
  });
  assert.equal(d.audioTracks[2].clips[1].index, 1); // where each clip sits on its track, for the every-track build
  assert.equal(d.videoTracks[1].clips[0].mediaPath, ""); // a generated item has no file
  assert.equal(d.audioTracks[1].clips[0].inSec, 42.5);
  assert.equal(d.audioTracks[2].clips[0].isSequence, true);
  assert.equal(d.audioTracks[2].clips[1].speed, 2); // 200% reported as a percentage
  assert.equal(d.audioTracks[2].clips[1].disabled, true);
});

test("an unknown or missing sequence id falls back to the active sequence", () => {
  const { ISTV } = loadHost();
  assert.equal(call(ISTV, "getSequenceLayout", { sequenceId: "nope" }).data.id, "seq-1");
  assert.equal(call(ISTV, "getSequenceLayout").data.id, "seq-1");
});

test("the layout feeds the panel's timeline module end to end", () => {
  const timeline = require("../js/timeline");
  const { ISTV } = loadHost();
  const layout = timeline.normalizeLayout(call(ISTV, "getSequenceLayout", { sequenceId: "seq-1" }).data);
  assert.equal(timeline.primaryPicturePath(layout), "/m/camA_01.mov");
  assert.equal(timeline.defaultAudioTrack(layout), 0);
  const a3 = timeline.audioPlan(layout, 2);
  assert.match(a3.error, /no clip that can be read/);
});

test("buildReels cuts each span from its own file and lays separate audio on the last track", () => {
  const { ISTV, log } = loadHost();
  const res = call(ISTV, "buildReels", {
    sourcePath: "/m/camA_01.mov",
    canvas: { width: 1080, height: 1920 },
    captionMode: "none",
    reels: [{
      id: 1, index: 1, title: "SQ-01 Crossing two files",
      segments: [
        { startSec: 1800, endSec: 1810, role: "HOOK", sourcePath: "/m/camA_01.mov",
          audio: { sourcePath: "/m/recorder.wav", startSec: 1832.5, endSec: 1842.5 } },
        { startSec: 0, endSec: 15, role: "PAYOFF", sourcePath: "/m/camA_02.mov",
          audio: { sourcePath: "/m/recorder.wav", startSec: 1842.5, endSec: 1857.5 } },
      ],
    }],
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const built = res.data.built[0];
  assert.equal(built.ok, true);
  assert.equal(built.sequenceName, "Reel 01 - SQ-01 Crossing two files");
  assert.equal(built.durationSec, 25);
  assert.equal(built.separateAudio, 2);
  assert.deepEqual(log, [
    { track: "V1", how: "insert", file: "/m/camA_01.mov", at: 0, in: 1800, out: 1810 },
    { track: "A3", how: "overwrite", file: "/m/recorder.wav", at: 0, in: 1832.5, out: 1842.5 },
    { track: "V1", how: "insert", file: "/m/camA_02.mov", at: 10, in: 0, out: 15 },
    { track: "A3", how: "overwrite", file: "/m/recorder.wav", at: 10, in: 1842.5, out: 1857.5 },
  ]);
  assert.ok(res.data.warnings.some((w) => /selected audio is a separate file/.test(w)));
});

test("buildReels without per-span files still cuts from the one source file", () => {
  const { ISTV, log } = loadHost();
  const res = call(ISTV, "buildReels", {
    sourcePath: "/m/camA_01.mov",
    canvas: { width: 1080, height: 1920 },
    captionMode: "none",
    reels: [{ id: 1, index: 1, title: "Old style", segments: [{ startSec: 5, endSec: 20, role: "HOOK" }] }],
  });
  assert.equal(res.data.built[0].ok, true);
  assert.equal(res.data.built[0].separateAudio, 0);
  assert.deepEqual(log, [{ track: "V1", how: "insert", file: "/m/camA_01.mov", at: 0, in: 5, out: 20 }]);
});

test("a span whose file cannot be found is left out with a warning, not a crash", () => {
  const { ISTV, log } = loadHost();
  const res = call(ISTV, "buildReels", {
    sourcePath: "/m/camA_01.mov",
    canvas: { width: 1080, height: 1920 },
    captionMode: "none",
    reels: [{ id: 1, index: 1, title: "Missing", segments: [
      { startSec: 0, endSec: 5, sourcePath: "/m/gone.mov" },
      { startSec: 5, endSec: 9, sourcePath: "/m/camA_02.mov" },
    ] }],
  });
  assert.equal(res.data.built[0].ok, true);
  assert.equal(res.data.built[0].segments, 1);
  assert.equal(log.length, 1);
  assert.ok(res.data.warnings.some((w) => /gone\.mov/.test(w)));
});
