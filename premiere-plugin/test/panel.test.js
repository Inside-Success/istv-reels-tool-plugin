"use strict";

/**
 * The panel controller (js/main.js) driven end to end with stand-ins for the
 * three things it normally needs: the panel's HTML page, Premiere (jsx/host.jsx
 * runs against a fake project), and the backend.
 *
 * It follows the editor's path: the sequence is detected, an audio track is
 * picked, a transcript file is loaded, reels are generated and then built. It
 * proves the controller's own wiring. It does not prove Premiere's real API or
 * the real backend behave like the stand-ins.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

// Keep the panel's caches and config away from the real ones on this machine.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "istv-panel-test-"));
process.env.TMPDIR = SANDBOX;
process.env.HOME = SANDBOX;
process.env.USERPROFILE = SANDBOX;

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("vm");

const EXT_ROOT = path.resolve(__dirname, "..");
const TICKS = 254016000000;

// ── a fake Premiere project for jsx/host.jsx ───────────────────────────────────
function coll(items, countName) {
  const c = {};
  items.forEach((it, i) => (c[i] = it));
  Object.defineProperty(c, countName, { get: () => items.length });
  const push = items.push.bind(items);
  items.push = (it) => { c[items.length] = it; return push(it); };
  return c;
}
function item(name, mediaPath) {
  return {
    name, type: 1, getMediaPath: () => mediaPath,
    setInPoint(t) { this._in = t.seconds; }, setOutPoint(t) { this._out = t.seconds; },
    getFootageInterpretation: () => ({ frameRate: 30 }),
  };
}
function clip(it, startSec, endSec, inSec) {
  return {
    name: it.name, projectItem: it, start: { seconds: startSec }, end: { seconds: endSec },
    inPoint: { seconds: inSec }, outPoint: { seconds: inSec + endSec - startSec },
    duration: { seconds: endSec - startSec }, components: coll([], "numItems"),
  };
}
function track(name, clips, log, label) {
  const items = clips.slice();
  const c = coll(items, "numItems");
  const reindex = () => { Object.keys(c).forEach((k) => delete c[k]); items.forEach((it, i) => (c[i] = it)); };
  const place = (how) => (it, time) => {
    log.push({ track: label, how, file: it.getMediaPath(), at: +time.seconds.toFixed(3), in: +it._in.toFixed(3), out: +it._out.toFixed(3) });
    const placed = clip(it, time.seconds, time.seconds + it._out - it._in, it._in);
    placed.setSelected = () => {};
    placed.remove = () => { log.push({ track: label, how: "remove", file: it.getMediaPath() }); items.splice(items.indexOf(placed), 1); reindex(); };
    items.push(placed);
  };
  return { name, clips: c, isMuted: () => false, setMute() {}, placeOnly: place("overwrite"), insertClip: place("insert"), overwriteClip: place("overwrite") };
}
function sequence(id, name, durationSec, video, audio, log, { lostSwitch = false } = {}) {
  const v = video.map((c, i) => track("Video " + (i + 1), c, log, "V" + (i + 1)));
  const a = audio.map((c, i) => track("Audio " + (i + 1), c, log, "A" + (i + 1)));
  return {
    sequenceID: id, name, end: String(durationSec * TICKS),
    videoTracks: coll(v, "numTracks"),
    audioTracks: coll(a, "numTracks"),
    // Like Premiere, placing a video clip also lays its own sound on the audio
    // track of the same number (when the file has sound).
    _linkSound: v.forEach((vt, i) => {
      const put = vt.overwriteClip;
      vt.overwriteClip = (it, time) => {
        put(it, time);
        if (a[i] && !/\.(png|jpg)$/i.test(it.getMediaPath())) a[i].overwriteClip(it, time);
      };
    }),
    // QE's addTracks, as the reel build uses it to match the edit's track count.
    addTracks(nv, _vAfter, na) {
      for (let i = 0; i < nv; i++) v.push(track("Video " + (v.length + 1), [], log, "V" + (v.length + 1)));
      for (let i = 0; i < na; i++) a.push(track("Audio " + (a.length + 1), [], log, "A" + (a.length + 1)));
    },
    // Sequence.overwriteClip: picture on one named track, sound (two channels) from another down.
    overwriteClip(it, time, vi, ai) {
      if (!/\.wav$/i.test(it.getMediaPath()) && !(lostSwitch && vi === 1)) v[vi].placeOnly(it, time);
      (/\.wav$/i.test(it.getMediaPath()) ? [0] : [0, 1]).forEach((ch) => { if (a[ai + ch]) a[ai + ch].placeOnly(it, time); });
      return true;
    },
    unlinkSelection: () => log.push({ how: "unlink" }),
    getSettings: () => ({}), setSettings: () => {}, markers: { createMarker: () => ({}) }, projectItem: { moveBin: () => {} },
  };
}
function makeHost({ withBroll = false, withCamB = false, lostSwitch = false } = {}) {
  const log = [];
  const cam1 = item("camA_01.mov", "/m/camA_01.mov");
  const cam2 = item("camA_02.mov", "/m/camA_02.mov");
  const rec = item("recorder.wav", "/m/recorder.wav");
  const broll = item("broll.mov", "/m/broll.mov");
  const camB = item("camB_01.mov", "/m/camB_01.mov");
  const session = sequence("seq-1", "Maya Interview", 3600,
    [[clip(cam1, 0, 1800, 10), clip(cam2, 1800, 3600, 0)], withCamB ? [clip(camB, 0, 3600, 3)] : withBroll ? [clip(broll, 1797, 1801, 20)] : []],
    [[clip(cam1, 0, 1800, 10), clip(cam2, 1800, 3600, 0)], [clip(rec, 0, 3600, 42.5)], []], log);
  const oldReel = sequence("seq-2", "Reel 01 - Old", 30, [[]], [[]], log);
  const sequences = [session, oldReel];
  const project = {
    rootItem: { children: coll([cam1, cam2, rec, broll, camB], "numItems"), createBin: (name) => ({ name, type: 2, children: coll([], "numItems"), moveBin() {} }) },
    sequences: coll(sequences, "numSequences"),
    activeSequence: session,
    importFiles() {},
    createNewSequence(name) {
      const s = sequence("new-" + sequences.length, name, 0, [[]], [[], [], []], log, { lostSwitch });
      sequences.push(s);
      project.activeSequence = s;
      return s;
    },
  };
  const sandbox = {
    app: { project, enableQE() {}, version: "25.0 test", appName: "Premiere Pro" },
    qe: { project: { newSequence: (name) => project.createNewSequence(name), getActiveSequence: () => project.activeSequence } },
    ProjectItemType: { BIN: 2, CLIP: 1 },
    Time: function Time() { this.seconds = 0; this.ticks = "0"; },
    ISTV_Captions: { apply: () => { log.push({ how: "captions" }); return { mode: "karaoke", count: 0 }; } },
    $: { writeln() {} },
    Folder: { temp: { fsName: SANDBOX } },
    File: function File() { this.open = () => true; this.write = () => {}; this.close = () => {}; },
    JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT_ROOT, "jsx", "host.jsx"), "utf8"), sandbox);
  return { sandbox, log, project };
}

// ── a fake page ───────────────────────────────────────────────────────────────
function makeElement(tagName) {
  const classes = new Set();
  const el = {
    tagName: tagName || "div", value: "", textContent: "", disabled: false, checked: false, title: "", max: "",
    className: "", children: [], options: [], listeners: {}, dataset: {}, style: {},
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      replace: (a, b) => { classes.delete(a); classes.add(b); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
    },
    addEventListener(type, fn) { el.listeners[type] = fn; },
    appendChild(child) { el.children.push(child); if (child.tagName === "option") el.options.push(child); return child; },
    querySelector: () => makeElement("span"),
    querySelectorAll: () => [],
    click() { if (el.listeners.click) return el.listeners.click({ target: el }); },
    focus() {},
  };
  let html = "";
  Object.defineProperty(el, "innerHTML", {
    get: () => html,
    set: (v) => { html = String(v); if (!html) { el.children.length = 0; el.options.length = 0; } },
  });
  return el;
}

function bootPanel({ withoutSequenceApi = false, withBroll = false, withCamB = false, lostSwitch = false, selectAnswer = () => ANALYSIS } = {}) {
  const host = makeHost({ withBroll, withCamB, lostSwitch });
  if (withoutSequenceApi) {
    // An older host script / Premiere build with no way to list sequences.
    delete host.sandbox.ISTV.listSequences;
    delete host.sandbox.ISTV.getSequenceLayout;
  }
  const elements = {};
  let onReady = null;
  global.document = {
    getElementById: (id) => elements[id] || (elements[id] = makeElement()),
    createElement: (tag) => makeElement(tag),
    querySelectorAll: () => [],
    querySelector: () => makeElement(),
  };
  global.window = { addEventListener: (type, fn) => { if (type === "DOMContentLoaded") onReady = fn; } };
  global.SystemPath = { EXTENSION: "extension" };
  const hostCalls = [];
  global.CSInterface = function CSInterface() {
    this.getSystemPath = () => EXT_ROOT;
    this.evalScript = (expr, cb) => {
      let out;
      if (/\$\.evalFile/.test(expr)) out = "ok"; // loadHost(): host.jsx is already loaded above
      else {
        hostCalls.push(expr.slice(0, expr.indexOf("(")));
        try { out = vm.runInContext(expr, host.sandbox); } catch (e) { out = "EvalScript error."; }
      }
      setImmediate(() => cb(out));
    };
  };

  // The backend: nothing here may reach a real server.
  const backend = require(path.join(EXT_ROOT, "js", "backend.js"));
  const selectCalls = [];
  backend.health = async () => ({ ok: true, revai_key: true, claude_key: true, auth_required: false });
  backend.verifyToken = async () => ({ ok: true });
  backend.uploadAudio = async () => { throw new Error("test must not upload audio"); };
  backend.selectReels = async (transcript, name, num, opts) => {
    const call = { words: transcript.words.length, name, num, twoPerson: opts.twoPerson };
    if (opts.viralReels) call.viralReels = true;
    selectCalls.push(call);
    return selectAnswer(opts);
  };

  delete require.cache[path.join(EXT_ROOT, "js", "main.js")];
  require(path.join(EXT_ROOT, "js", "main.js"));
  return { host, elements, hostCalls, selectCalls, ready: () => onReady(), el: (id) => global.document.getElementById(id) };
}

// A transcript on the SEQUENCE clock: one answer that runs across the change of
// camera file at 1800s.
const WORDS = "Hiring too fast is the biggest mistake I see founders make every single year.".split(" ");
const TRANSCRIPT = {
  words: WORDS.map((w, i) => ({ index: i, word: w, start: 1795 + i * 0.7, end: 1795 + i * 0.7 + 0.5, speaker: 0 })),
};
const ANALYSIS = {
  reels: [{
    id: 1, rank: 1, title: "Hiring too fast", caption: "A draft.", hashtags: [],
    editor_cut_sheet: [{ start_time_seconds: 1794.9, end_time_seconds: 1805.2, role: "HOOK" }],
    timestamped_words: TRANSCRIPT.words.map((w) => ({ word: w.word, time: w.start, start: w.start, end: w.end, index: w.index, speaker: 0 })),
  }],
};

const settle = () => new Promise((r) => setTimeout(r, 30));

test("the panel detects the sequence, takes an audio track and a transcript file, then builds from the right files", async () => {
  const panel = bootPanel();
  await panel.ready();
  await settle();

  // 1. The active sequence is detected; reels this panel built are not offered.
  const seq = panel.el("sequenceSelect");
  assert.deepEqual(seq.options.map((o) => o.value), ["seq-1"]);
  assert.match(seq.options[0].textContent, /Maya Interview {2}\(active\)/);
  assert.equal(seq.value, "seq-1");

  // 2. Audio tracks A1..A3 are listed; the empty one cannot be picked; A1 is preselected.
  const tracks = panel.el("audioTrackSelect");
  assert.deepEqual(tracks.options.map((o) => [o.value, o.disabled]), [["0", false], ["1", false], ["2", true]]);
  assert.match(tracks.options[0].textContent, /^A1 {2}· {2}2 clips {2}· {2}60:00 {2}· {2}camA_01\.mov \+1$/);
  assert.match(tracks.options[2].textContent, /A3 {2}· {2}empty/);
  assert.equal(tracks.value, "0");
  assert.match(panel.el("sourceLine").innerHTML, /Audio A1: all channels of camA_01\.mov, all channels of camA_02\.mov/);
  assert.equal(panel.el("generateBtn").disabled, false);

  // 3. The editor picks A2, the separate recorder.
  tracks.value = "1";
  tracks.listeners.change();
  assert.match(panel.el("sourceLine").innerHTML, /Audio A2: all channels of recorder\.wav/);
  assert.match(panel.el("sourceLine").innerHTML, /separate file from the picture/);

  // 4. "Use a transcript file": Generate waits for a file, then accepts one.
  const mode = panel.el("transcriptMode");
  mode.value = "file";
  mode.listeners.change();
  assert.equal(panel.el("generateBtn").disabled, true);
  assert.equal(panel.el("transcriptFileRow").classList.contains("hidden"), false);
  const file = path.join(SANDBOX, "session.json");
  fs.writeFileSync(file, JSON.stringify(TRANSCRIPT));
  panel.el("transcriptFileInput").listeners.change({ target: { files: [{ path: file }], value: "x" } });
  assert.match(panel.el("transcriptFileLine").textContent, /session\.json · 14 words · .* · ISTV Reel Tool transcript/);
  assert.equal(panel.el("generateBtn").disabled, false);

  // 5. Generate a two-person documentary: no audio is uploaded, the file's words go to selection.
  panel.el("twoPerson").checked = true;
  panel.el("speaker").value = "Maya Chen";
  await panel.el("generateBtn").listeners.click();
  await settle();
  assert.deepEqual(panel.selectCalls, [{
    words: 14, name: "Maya Chen", num: 10, twoPerson: true,
  }]);
  assert.match(panel.el("pipeMsg").textContent, /1 reels selected/);
  assert.equal(panel.el("reelCount").textContent, 1);

  // 6. Build: the reel crosses the change of camera file, so it is cut from both
  //    files in their own time, with the recorder's matching audio under each.
  await panel.el("buildAllBtn").listeners.click();
  await settle();
  assert.ok(panel.host.log.some((e) => e.how === "captions"), "regular reels keep their subtitles");
  assert.deepEqual(panel.host.log.filter((e) => e.how !== "captions"), [
    { track: "V1", how: "insert", file: "/m/camA_01.mov", at: 0, in: 1804.9, out: 1810 },
    { track: "A3", how: "overwrite", file: "/m/recorder.wav", at: 0, in: 1837.4, out: 1842.5 },
    { track: "V1", how: "insert", file: "/m/camA_02.mov", at: 5.1, in: 0, out: 5.2 },
    { track: "A3", how: "overwrite", file: "/m/recorder.wav", at: 5.1, in: 1842.5, out: 1847.7 },
  ]);
  const built = panel.host.project.activeSequence;
  assert.equal(built.name, "Reel 01 - Hiring too fast");
  assert.ok(panel.hostCalls.indexOf("ISTV.listSequences") !== -1 && panel.hostCalls.indexOf("ISTV.getSequenceLayout") !== -1);
});

test("when sequences cannot be listed, the panel falls back to the single clip it always used", async () => {
  const panel = bootPanel({ withoutSequenceApi: true });
  await panel.ready();
  await settle();
  assert.equal(panel.el("sequenceField").classList.contains("hidden"), true);
  assert.equal(panel.el("audioTrackField").classList.contains("hidden"), true);
  assert.match(panel.el("sourceLine").innerHTML, /camA_01\.mov/);
  assert.match(panel.el("sourceLine").innerHTML, /\/m\/camA_01\.mov/);
  assert.equal(panel.el("generateBtn").disabled, false);
  assert.ok(panel.hostCalls.indexOf("ISTV.getActiveSource") !== -1);
});

test("with Cut every track ticked, the reel carries B-roll and every audio track, each on its own track", async () => {
  const panel = bootPanel({ withBroll: true });
  await panel.ready();
  await settle();
  const file = path.join(SANDBOX, "every-track.json");
  fs.writeFileSync(file, JSON.stringify(TRANSCRIPT));
  panel.el("transcriptMode").value = "file";
  panel.el("transcriptMode").listeners.change();
  panel.el("transcriptFileInput").listeners.change({ target: { files: [{ path: file }], value: "x" } });
  await panel.el("generateBtn").listeners.click();
  await settle();

  panel.el("everyTrack").checked = true;
  panel.host.log.length = 0;
  await panel.el("buildAllBtn").listeners.click();
  await settle();
  const log = panel.host.log;
  const placedOn = (label) => log.filter((e) => e.track === label && e.how === "overwrite").map((e) => [e.file, e.at, e.in, e.out]);
  // The reel runs 1794.9s-1805.2s of the edit. V1: both camera files across the change at 1800s.
  assert.deepEqual(placedOn("V1"), [["/m/camA_01.mov", 0, 1804.9, 1810], ["/m/camA_02.mov", 5.1, 0, 5.2]]);
  // V2: the B-roll that sits over 1797s-1801s, at 2.1s into the reel.
  assert.deepEqual(placedOn("V2"), [["/m/broll.mov", 2.1, 20, 24]]);
  // The sound video placement brought in is removed, then the edit's audio tracks are laid as they are.
  assert.ok(log.some((e) => e.how === "remove"));
  assert.deepEqual(placedOn("A2"), [["/m/recorder.wav", 0, 1837.4, 1847.7]]);
  assert.deepEqual(placedOn("A1").slice(-2), [["/m/camA_01.mov", 0, 1804.9, 1810], ["/m/camA_02.mov", 5.1, 0, 5.2]]);
  // Nothing extra is left on the audio tracks: A1 holds the two camera clips, A2 the recorder.
  const reel = panel.host.project.activeSequence;
  assert.equal(reel.audioTracks[0].clips.numItems, 2);
  assert.equal(reel.audioTracks[1].clips.numItems, 1);
  assert.equal(reel.videoTracks[1].clips.numItems, 1);
});

test("Viral reels sends viral_reels; the regular button does not", async () => {
  const panel = bootPanel({ selectAnswer: (opts) => (opts.viralReels ? { ...ANALYSIS, viral_reels: true } : ANALYSIS) });
  await panel.ready();
  await settle();
  const file = path.join(SANDBOX, "viral.json");
  fs.writeFileSync(file, JSON.stringify(TRANSCRIPT));
  panel.el("transcriptMode").value = "file";
  panel.el("transcriptMode").listeners.change();
  assert.equal(panel.el("viralBtn").disabled, true, "waits for the transcript file like Generate does");
  panel.el("transcriptFileInput").listeners.change({ target: { files: [{ path: file }], value: "x" } });
  assert.equal(panel.el("viralBtn").disabled, false);

  await panel.el("viralBtn").listeners.click();
  assert.equal(panel.selectCalls.length, 0, "no name: stops before spending anything");
  assert.match(panel.el("toast").textContent, /Speaker name/);
  panel.el("speaker").value = "Don Legun";
  await panel.el("viralBtn").listeners.click();
  await settle();
  await panel.el("generateBtn").listeners.click();
  await settle();
  assert.deepEqual(panel.selectCalls.map((c) => c.viralReels === true), [true, false]);
});

test("Viral reels warns when the backend has not been updated for it", async () => {
  const panel = bootPanel(); // this backend returns regular reels with no viral_reels mark
  await panel.ready();
  await settle();
  const file = path.join(SANDBOX, "viral-old-backend.json");
  fs.writeFileSync(file, JSON.stringify(TRANSCRIPT));
  panel.el("transcriptMode").value = "file";
  panel.el("transcriptMode").listeners.change();
  panel.el("transcriptFileInput").listeners.change({ target: { files: [{ path: file }], value: "x" } });
  panel.el("speaker").value = "Don Legun";
  await panel.el("viralBtn").listeners.click();
  await settle();
  assert.match(panel.el("toast").textContent, /backend has not been updated for Viral reels/);
});

for (const lostSwitch of [false, true]) test("viral reels: " + (lostSwitch
  ? "a build that loses Cam B is reported as failed, never as built"
  : "labelled, in playback order, switching cameras, with the question document saved"), async () => {
  // Two takes: the hook comes from later in the recording (10s), the rest from earlier (12s).
  const viral = {
    viral_reels: true,
    questions: [{ id: 1, question: "Who checks on him?" }, { id: 2, question: "What makes you laugh?", skip_reason: "He did not answer" }],
    reels: [{
      id: 1, rank: 1, title: "t", question_id: 1, question: "Who checks on him?", question_label: "Who checks on him", hashtags: [],
      review_notes: ["Add 988."],
      camera_cues: [{ time: 900, camera: "A" }, { time: 700, camera: "B" }],
      editor_cut_sheet: [
        { order: 1, start_time_seconds: 900, end_time_seconds: 910, role: "HOOK" },
        { order: 2, start_time_seconds: 700, end_time_seconds: 712, role: "PAYOFF" },
      ],
      timestamped_words: [{ word: "Hook.", time: 901, start: 901, end: 902 }, { word: "Rest.", time: 701, start: 701, end: 702 }],
    }],
  };
  const panel = bootPanel({ withCamB: true, lostSwitch, selectAnswer: (opts) => (opts.viralReels ? viral : ANALYSIS) });
  await panel.ready();
  await settle();
  const file = path.join(SANDBOX, "viral-build.json");
  fs.writeFileSync(file, JSON.stringify(TRANSCRIPT));
  panel.el("transcriptMode").value = "file";
  panel.el("transcriptMode").listeners.change();
  panel.el("transcriptFileInput").listeners.change({ target: { files: [{ path: file }], value: "x" } });
  panel.el("speaker").value = "Don Legun";

  // Keep the document out of the fake footage folder.
  const real = { mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync };
  const saved = {};
  fs.mkdirSync = (p, o) => (String(p).includes("ISTV_Viral_Reels") ? undefined : real.mkdirSync(p, o));
  fs.writeFileSync = (p, d, o) => { if (String(p).includes("ISTV_Viral_Reels")) saved[path.basename(p)] = d; else real.writeFileSync(p, d, o); };
  try {
    await panel.el("viralBtn").listeners.click();
    await settle();
  } finally {
    Object.assign(fs, real);
  }
  const doc = saved["Don Legun - Viral Reels Questions.docx"].toString("utf8");
  ["VRL-01-Don Legun-Who checks on him", "Who checks on him?", "What makes you laugh?: He did not answer", "Add 988."].forEach((t) => assert.ok(doc.includes(t), t));

  panel.host.log.length = 0;
  await panel.el("buildAllBtn").listeners.click();
  await settle();
  assert.equal(panel.host.project.activeSequence.name, "VRL-01-Don Legun-Who checks on him");
  assert.ok(!panel.host.log.some((e) => e.how === "captions"), "no subtitles on viral reels");
  assert.match(panel.el("toast").textContent, /no subtitles/);
  if (lostSwitch) {
    assert.match(panel.el("toast").textContent, /Built 0 reel/);
    return;
  }
  // What is really on the reel's tracks at the end, not just what was asked for.
  const reel = panel.host.project.activeSequence;
  const on = (tracks, i) => Array.from({ length: tracks[i].clips.numItems }, (_, k) => tracks[i].clips[k])
    .map((c) => [c.projectItem.getMediaPath(), ...[c.start.seconds, c.inPoint.seconds, c.outPoint.seconds].map((n) => Math.round(n * 100) / 100)]);
  const placedOn = (label) => on(label[0] === "V" ? reel.videoTracks : reel.audioTracks, label[1] - 1);
  assert.deepEqual(placedOn("V1"), [["/m/camA_01.mov", 0, 910, 920], ["/m/camA_01.mov", 10, 710, 722]], "the later hook plays first");
  assert.deepEqual(placedOn("V2"), [["/m/camB_01.mov", 10, 703, 715]], "Cam B covers the join");
  assert.deepEqual(placedOn("A1"), [["/m/recorder.wav", 0, 942.5, 952.5], ["/m/recorder.wav", 10, 742.5, 754.5]], "the voice plays once, from the chosen track");
  for (let i = 1; i < reel.audioTracks.numTracks; i++) assert.equal(reel.audioTracks[i].clips.numItems, 0, "no camera sound left on A" + (i + 1));
});
