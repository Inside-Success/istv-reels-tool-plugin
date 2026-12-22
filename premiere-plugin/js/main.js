"use strict";

/*
 * ISTV Reel Tool — panel controller.
 *
 * Runs in the CEP panel (Node.js enabled). It orchestrates the AI half of the
 * pipeline exactly like the old Electron app, then hands finished reels to the
 * ExtendScript host (host.jsx) to build inside Premiere:
 *
 *   pick the sequence (the active one by default) and one of its audio tracks
 *     → assemble that track's audio from its clips (bundled FFmpeg)
 *     → upload + transcribe (backend / Rev.ai), or read a transcript file
 *     → select reels (backend / Claude, v2_test2 profile)
 *     → build one 9:16 sequence per reel in Premiere (host.jsx)
 *
 * The full video never leaves the machine — only the mono 16 kHz MP3 is uploaded.
 */

/* global CSInterface, SystemPath */

// ── Node modules (loaded by absolute path from the extension root) ─────────────
const path = require("path");
const cs = new CSInterface();
const EXT_ROOT = cs.getSystemPath(SystemPath.EXTENSION);

// NOTE: Adobe's own CEP docs confirm CSInterface.resizeContent() is a no-op
// for Panel-type extensions in Premiere Pro specifically (it only works for
// Custom/modal extensions) — there is no scripted way to force this panel's
// size once Premiere has cached a manually-resized geometry for it. The
// manifest's <Geometry><Size> (CSXS/manifest.xml) is the real default, but it
// only applies the first time this extension is ever opened on a machine —
// after that, drag-resize once and Premiere remembers it from then on.
const backend = require(path.join(EXT_ROOT, "js", "backend.js"));
const updater = require(path.join(EXT_ROOT, "js", "updater.js"));
const ffmpeg = require(path.join(EXT_ROOT, "js", "ffmpeg.js"));
const captionDoc = require(path.join(EXT_ROOT, "js", "captionDoc.js"));
const captionTemplates = require(path.join(EXT_ROOT, "js", "captionTemplates.js"));
const premiereXml = require(path.join(EXT_ROOT, "js", "premiereXml.js"));
const { createCaptionPanel } = require(path.join(EXT_ROOT, "js", "captionPanel.js"));
const config = require(path.join(EXT_ROOT, "js", "config.js"));
const timeline = require(path.join(EXT_ROOT, "js", "timeline.js"));
const transcriptImport = require(path.join(EXT_ROOT, "js", "transcriptImport.js"));
const viralDoc = require(path.join(EXT_ROOT, "js", "viralDoc.js"));
const { DEFAULT_CANVAS } = config;

// Fallback words-per-MOGRT-pop when a template doesn't specify karaoke.chunkSize
// (see buildCaptionBlocksForTemplate — chunk size is otherwise template-driven).
const CAPTION_CHUNK_SIZE = 4;
const PREMIERE_EDITABLE_KARAOKE_CHUNK_SIZE = 1;

/** Karaoke-style MOGRT chunk size for a template — see §5/§7b: this is words
 *  per pop-in, not a per-word color sweep (Premiere/ExtendScript can't do that). */
function chunkSizeForTemplate(templateId) {
  const t = captionTemplates.getTemplate(templateId);
  const n = t && t.karaoke && Number(t.karaoke.chunkSize);
  return Number.isFinite(n) && n > 0 ? n : CAPTION_CHUNK_SIZE;
}

/** Karaoke MOGRT blocks are generated FROM the caption doc (not the raw
 *  transcript) so panel edits — text changes, split/merge, SRT import — are
 *  what actually gets built into the sequence (§1). */
function buildCaptionBlocksForTemplate(doc, templateId) {
  return captionDoc.docToCaptionBlocks(doc, { chunkSize: chunkSizeForTemplate(templateId) });
}

/** Recompute a reel's MOGRT caption blocks after its caption doc changes
 *  (template swap, edits, SRT import) — called from the caption panel. */
function rebuildCaptionBlocks(reel) {
  reel.captionBlocks = buildCaptionBlocksForTemplate(reel.captionDoc, reel.captionDoc.templateId);
}

/**
 * Build the Premiere caption graphics XML (js/premiereXml.js) for a reel —
 * the primary caption path (see jsx/captions.jsx applyGraphicsXml). Pattern
 * from JorianWoltjer/AutoCaptions: a plain FCP7 XML sequence Premiere imports
 * natively, with text/style baked into each clip — no MOGRT file, no
 * importMGT, no runtime property-guessing. Empty string if the reel has no
 * cues yet (nothing to render).
 *
 * `fps` must be the SAME rate host.jsx will actually apply to the reel
 * sequence (see resolveTrueFps) — not just the raw ffprobe value, which can
 * genuinely differ from Premiere's own footage interpretation for some
 * footage. A caption sequence built at one fps nested inside a reel running
 * at a different one drifts out of sync over the reel's length (reported as
 * captions starting in sync and slowly landing later — the signature of a
 * frame-rate mismatch, not a placement bug).
 */
function buildXmlForReel(reel, fps) {
  const doc = reel.captionDoc;
  if (!doc || !Array.isArray(doc.cues) || !doc.cues.length) return "";
  const template = captionTemplates.getTemplate(doc.templateId);
  const clips = premiereXml.clipsFromCaptionDoc(doc, template, {
    mode: "karaoke",
    chunkSize: PREMIERE_EDITABLE_KARAOKE_CHUNK_SIZE,
    fps,
    width: DEFAULT_CANVAS.width,
  });
  if (!clips.length) return "";
  return premiereXml.buildCaptionSequenceXml(clips, {
    fps,
    width: DEFAULT_CANVAS.width,
    height: DEFAULT_CANVAS.height,
    sequenceName: `Captions (${reel.title || "Reel"})`,
  });
}

/**
 * Ask Premiere for the source clip's own footage-interpretation frame rate —
 * the exact same call host.jsx's buildOneReel makes to set the reel
 * sequence's real fps — and cache it. Falls back to the ffprobe value (or
 * 30) if the host call fails, same as host.jsx's own fallback chain, so a
 * failure here degrades gracefully rather than blocking Build.
 */
async function resolveTrueFps() {
  const probedFps = (state.source && state.source.meta && state.source.meta.fps) || 30;
  if (state.trueFps) return state.trueFps;
  if (!state.source || !state.source.path) return probedFps;
  try {
    const res = await hostCall("getSourceFrameRate", { sourcePath: state.source.path, fallbackFps: probedFps });
    const fps = res.ok && res.data && res.data.fps > 0 ? res.data.fps : probedFps;
    state.trueFps = fps;
    return fps;
  } catch (e) {
    return probedFps;
  }
}

// Presets: prefer a bundled custom template, else auto-detect Premiere's
// built-in 9:16 sequence preset + caption MOGRT so the plugin works out of the
// box with zero manual setup.
const fs = require("fs");

function firstExisting(paths) {
  for (const p of paths) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (e) {
      /* ignore */
    }
  }
  return "";
}

/**
 * Reveal a folder in the OS file manager. Never allowed to take the panel down.
 *
 * TWO THINGS TO KNOW. First, the command is per-OS: `explorer` does not exist on
 * macOS. Second, and less obvious, a missing binary is NOT throwable — spawn()
 * returns normally and delivers ENOENT as an asynchronous 'error' event, so a
 * try/catch around the call catches nothing and an 'error' event with no listener
 * is an uncaught exception. Hence the explicit listener: this is a nice-to-have
 * after the files are already written, and must never become a crash.
 */
function revealInFolder(dir) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    const child = require("child_process").spawn(cmd, [dir], { detached: true, windowsHide: true });
    child.on("error", () => {
      /* files are written; auto-opening the folder is optional */
    });
    child.unref();
  } catch (e) {
    /* ignore — see above */
  }
}

/**
 * Installed Premiere Pro program roots (any version), Windows + macOS.
 *
 * The macOS branch is fiddly and was wrong once before, silently: Adobe's standard
 * layout is a VERSION FOLDER containing the bundle —
 * `/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app` — so joining
 * "Contents" straight onto the folder yields a path that cannot exist. Every Mac
 * then found no 9:16 sequence preset and editors silently got reels at the
 * project's raster (16:9) instead of 1080x1920. Both layouts are handled here, and
 * `~/Applications` is checked as well as `/Applications`.
 */
function adobeRoots() {
  const out = [];
  const push = (p) => {
    try {
      if (p && out.indexOf(p) === -1 && fs.existsSync(p)) out.push(p);
    } catch (e) {
      /* ignore */
    }
  };
  const readdir = (p) => {
    try {
      return fs.existsSync(p) ? fs.readdirSync(p) : [];
    } catch (e) {
      return [];
    }
  };

  if (process.platform === "darwin") {
    for (const base of ["/Applications", path.posix.join(require("os").homedir(), "Applications")]) {
      for (const entry of readdir(base)) {
        if (!/Premiere Pro/i.test(entry)) continue;
        const full = path.posix.join(base, entry);
        if (/\.app$/i.test(entry)) {
          push(path.posix.join(full, "Contents")); // the bundle sits directly in /Applications
          continue;
        }
        // A version folder holding the bundle: prefer the same-named .app, then
        // any Premiere .app inside it, then resources beside the bundle.
        push(path.posix.join(full, entry + ".app", "Contents"));
        for (const inner of readdir(full)) {
          if (/Premiere Pro.*\.app$/i.test(inner)) push(path.posix.join(full, inner, "Contents"));
        }
        push(path.posix.join(full, "Contents"));
      }
    }
    return out;
  }

  for (const base of ["C:\\Program Files\\Adobe", "C:\\Program Files (x86)\\Adobe"]) {
    for (const entry of readdir(base)) {
      if (/Premiere Pro/i.test(entry)) push(path.win32.join(base, entry));
    }
  }
  return out;
}

/** Find a 9:16 sequence preset: bundled first, else Premiere's built-in Social one. */
function findVerticalPreset() {
  const bundled = path.join(EXT_ROOT, "presets", "ISTV_Vertical_1080x1920.sqpreset");
  if (fs.existsSync(bundled)) return bundled;
  for (const root of adobeRoots()) {
    const dir = path.join(root, "Settings", "SequencePresets", "Social");
    try {
      if (!fs.existsSync(dir)) continue;
      const f = fs.readdirSync(dir).find((n) => /9x16/i.test(n) && n.toLowerCase().endsWith(".sqpreset"));
      if (f) return path.join(dir, f);
    } catch (e) {
      /* ignore */
    }
  }
  return "";
}

/** Find a caption MOGRT — LEGACY only. The default caption path is now the
 *  FCP XML importer (js/premiereXml.js, jsx/captions.jsx applyGraphicsXml),
 *  which needs no MOGRT file at all. This stays only so captions.jsx's old
 *  applyKaraoke (importMGT) remains reachable if ever needed by hand. */
function findCaptionMogrt() {
  const bundled = path.join(EXT_ROOT, "presets", "captions.mogrt");
  if (fs.existsSync(bundled)) return bundled;
  for (const root of adobeRoots()) {
    const dir = path.join(root, "Essential Graphics", "Captions and Subtitles");
    try {
      if (!fs.existsSync(dir)) continue;
      const files = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".mogrt"));
      const pick =
        files.find((n) => /simple web/i.test(n)) ||
        files.find((n) => /web caption/i.test(n)) ||
        files.find((n) => /caption/i.test(n)) ||
        files[0];
      if (pick) return path.join(dir, pick);
    } catch (e) {
      /* ignore */
    }
  }
  return "";
}

const VERTICAL_PRESET = findVerticalPreset();
const CAPTION_MOGRT = findCaptionMogrt();

// Cache the last selected reels so reopening the panel can restore them and the
// editor can re-build in Premiere WITHOUT re-transcribing (saves time + API cost).
const os = require("os");
const crypto = require("crypto");
const CACHE_FILE = path.join(os.tmpdir(), "istv-reel-tool-last.json");
function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({
      source: state.source,
      sourceFingerprint: reelsKey(),
      reels: state.reels,
    }), "utf8");
  } catch (e) {
    /* non-fatal */
  }
}
function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch (e) {
    return null;
  }
}

// ── Transcript cache (skip Rev.ai when the same source is re-run) ──────────────
// The Rev.ai transcript is the slow/paid step. We key a saved copy by a
// fingerprint of the SOURCE FILE (path + size + mtime), so re-running the exact
// same clip loads the transcript from disk and jumps straight to reel selection.
// Change the file (re-edit/re-export) and the fingerprint changes → it re-runs.
// Persisted under the user's home dir so it survives temp-dir cleanup and reboots.
const TRANSCRIPT_DIR = path.join(os.homedir(), ".istv-reel-tool", "transcripts");
const PROXY_DIR = path.join(os.homedir(), ".istv-reel-tool", "proxies");
function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    /* non-fatal */
  }
}
function sourceFingerprint(srcPath) {
  try {
    const st = fs.statSync(srcPath);
    return crypto
      .createHash("sha1")
      .update(String(srcPath) + "|" + st.size + "|" + Math.round(st.mtimeMs))
      .digest("hex")
      .slice(0, 16);
  } catch (e) {
    return crypto.createHash("sha1").update(String(srcPath || "unknown")).digest("hex").slice(0, 16);
  }
}
function transcriptCachePath(fp) {
  return path.join(TRANSCRIPT_DIR, fp + ".json");
}
function loadTranscriptCache(fp) {
  try {
    const t = JSON.parse(fs.readFileSync(transcriptCachePath(fp), "utf8"));
    return backend.hasTranscriptWords(t) ? t : null;
  } catch (e) {
    return null;
  }
}
function saveTranscriptCache(fp, transcript) {
  try {
    ensureDir(TRANSCRIPT_DIR);
    fs.writeFileSync(transcriptCachePath(fp), JSON.stringify(transcript), "utf8");
    return true;
  } catch (e) {
    return false;
  }
}

// ── panel state ────────────────────────────────────────────────────────────────
const state = {
  // The footage being cut. Two shapes:
  //   kind "sequence": { name, path, meta, sequenceId, layout, audioTrackIndex, plan }
  //     — a chosen sequence and audio track. Transcript and reel times are on the
  //     SEQUENCE clock; js/timeline.js maps them back to files. `path` is the
  //     longest picture clip's file (probed for fps/size, and the "home" folder).
  //   kind "file": { name, path, meta } — the single-clip fallback used when this
  //     Premiere build cannot list sequences. Times are on that file's clock.
  source: null,
  importedTranscript: null, // { transcript, format, fileName } when the editor supplied a transcript file
  analysis: null, // backend /select result
  reels: [], // normalized reels for display + build
  transcript: null, // last Rev.ai transcript (for the viewer + cache reuse)
  sourceFingerprint: null, // fingerprint of the current source (transcript cache key)
  trueFps: null, // Premiere's own footage-interpretation fps (see resolveTrueFps) — reset when source changes
};

// ── DOM refs ─────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const els = {
  hostBadge: $("hostBadge"),
  updateBtn: $("updateBtn"),
  sourceLine: $("sourceLine"),
  detectBtn: $("detectBtn"),
  sequenceField: $("sequenceField"),
  sequenceSelect: $("sequenceSelect"),
  audioTrackField: $("audioTrackField"),
  audioTrackSelect: $("audioTrackSelect"),
  transcriptMode: $("transcriptMode"),
  transcriptFileRow: $("transcriptFileRow"),
  transcriptFileBtn: $("transcriptFileBtn"),
  transcriptFileInput: $("transcriptFileInput"),
  transcriptFileLine: $("transcriptFileLine"),
  viewTranscriptBtn: $("viewTranscriptBtn"),
  smoothBtn: $("smoothBtn"),
  speaker: $("speaker"),
  numReels: $("numReels"),
  twoPerson: $("twoPerson"),
  everyTrack: $("everyTrack"),
  camBCrop: $("camBCrop"),
  forceTranscribe: $("forceTranscribe"),
  generateBtn: $("generateBtn"),
  viralBtn: $("viralBtn"),
  transcriptModal: $("transcriptModal"),
  transcriptBody: $("transcriptBody"),
  pipeline: $("pipeline"),
  steps: $("steps"),
  pipeMsg: $("pipeMsg"),
  reelsCard: $("reelsCard"),
  reelCount: $("reelCount"),
  reels: $("reels"),
  buildAllBtn: $("buildAllBtn"),
  regenerateBtn: $("regenerateBtn"),
  reelsDetailToggle: $("reelsDetailToggle"),
  reelsDetail: $("reelsDetail"),
  sourceDetailToggle: $("sourceDetailToggle"),
  sourceDetail: $("sourceDetail"),
  toast: $("toast"),
  stepBackBtn: $("stepBackBtn"),
  stepNextBtn: $("stepNextBtn"),
  authCard: $("authCard"),
  authMsg: $("authMsg"),
  authToken: $("authToken"),
  authSaveBtn: $("authSaveBtn"),
  authHideBtn: $("authHideBtn"),
  authWhere: $("authWhere"),
};

// ── wizard step navigation ───────────────────────────────────────────────────
// Three steps: 1 Source+Generate, 2 Working (pipeline progress), 3 Reels+Build.
// `maxUnlockedStep` tracks how far the user has actually progressed so Back/
// Next/dots never jump ahead of content that doesn't exist yet.
let currentStep = 1;
let maxUnlockedStep = 1;

function goToStep(n) {
  currentStep = Math.max(1, Math.min(maxUnlockedStep, n));
  updateWizardUI();
}

function updateWizardUI() {
  document.querySelectorAll(".step").forEach((el) => {
    el.classList.toggle("hidden", Number(el.dataset.step) !== currentStep);
  });
  document.querySelectorAll(".wdot").forEach((el) => {
    const n = Number(el.dataset.step);
    el.classList.toggle("active", n === currentStep);
    el.classList.toggle("done", n !== currentStep && n <= maxUnlockedStep);
    el.classList.toggle("locked", n > maxUnlockedStep);
  });
  if (els.stepBackBtn) els.stepBackBtn.disabled = currentStep <= 1;
  if (els.stepNextBtn) els.stepNextBtn.disabled = currentStep >= maxUnlockedStep;
}

// ── caption editor panel (§4) ────────────────────────────────────────────────
const captionPanel = createCaptionPanel({ toast, onChange: saveCache, importSrtForReel, rebuildCaptionBlocks, pullCaptionsFromPremiere });

// ── host bridge ────────────────────────────────────────────────────────────────

/** Run an ExtendScript expression; resolve with the parsed {ok,data|error}. */
function host(expr) {
  return new Promise((resolve) => {
    cs.evalScript(expr, (raw) => {
      if (raw === "EvalScript error." || /EvalScript error/.test(raw)) {
        resolve({ ok: false, error: "ExtendScript error running: " + expr });
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        resolve({ ok: false, error: "Bad host response: " + String(raw).slice(0, 200) });
      }
    });
  });
}

/** Call ISTV.<fn>(jsonArg) safely — jsonArg is embedded as a JS string literal. */
function hostCall(fn, arg) {
  const expr = arg === undefined ? `ISTV.${fn}()` : `ISTV.${fn}(${JSON.stringify(JSON.stringify(arg))})`;
  return host(expr);
}

/**
 * Load the ExtendScript host explicitly (json2 → captions → host, in order) via
 * $.evalFile with absolute paths. This is more reliable than the manifest
 * ScriptPath + //@include, which doesn't consistently process includes — without
 * json2.js the host's JSON.stringify is undefined and every ISTV call throws.
 * Resolves "ok" when both JSON and ISTV are defined afterward.
 */
function loadHost() {
  const jsxDir = path.join(EXT_ROOT, "jsx").replace(/\\/g, "/");
  const files = ["json2.js", "captions.jsx", "host.jsx"];
  // Load each file in its own try/catch so a parse/runtime failure names the file.
  const parts = files
    .map((f) => `try{ $.evalFile("${jsxDir}/${f}"); }catch(e){ return "err in ${f}: "+e.toString(); }`)
    .join(" ");
  const check =
    '(typeof ISTV!=="undefined" && typeof ISTV_Captions!=="undefined" && typeof JSON!=="undefined") ? "ok" ' +
    ': ("missing ISTV="+(typeof ISTV)+" caps="+(typeof ISTV_Captions)+" JSON="+(typeof JSON))';
  const expr = `(function(){ ${parts} return ${check}; })()`;
  return new Promise((resolve) => cs.evalScript(expr, (r) => resolve(r)));
}

// ── pipeline UI ─────────────────────────────────────────────────────────────────
const STEPS = [
  { key: "source", label: "Detect source" },
  { key: "extract", label: "Extract audio" },
  { key: "upload", label: "Upload audio" },
  { key: "transcribe", label: "Transcribe" },
  { key: "select", label: "Select reels" },
];

function renderSteps() {
  els.steps.innerHTML = "";
  STEPS.forEach((s) => {
    const li = document.createElement("li");
    li.id = "step-" + s.key;
    li.innerHTML = `<span class="dot">○</span><span class="lbl">${s.label}</span><span class="pct"></span>`;
    els.steps.appendChild(li);
  });
}
// Status is conveyed by icon + weight, not color (no accent hue in this UI —
// see css/styles.css), so each state needs a visibly distinct glyph.
const STEP_DOT_ICON = { "": "○", active: "●", done: "✓", err: "✕" };
function stepState(key, cls, pct) {
  const li = $("step-" + key);
  if (!li) return;
  li.classList.remove("active", "done", "err");
  if (cls) li.classList.add(cls);
  const dot = li.querySelector(".dot");
  if (dot) dot.textContent = STEP_DOT_ICON[cls || ""] || STEP_DOT_ICON[""];
  const p = li.querySelector(".pct");
  if (p) p.textContent = pct != null ? Math.round(pct * 100) + "%" : "";
}
function pipeMsg(msg) {
  els.pipeMsg.textContent = msg || "";
}
function toast(msg, kind) {
  els.toast.textContent = msg;
  els.toast.className = "toast " + (kind || "");
  els.toast.classList.remove("hidden");
}

// ── backend reachability + access token ──────────────────────────────────────

/** Reveal the token prompt with an explanation of why it appeared. */
function showAuthCard(message) {
  if (!els.authCard) return;
  const cfg = config.current();
  els.authMsg.textContent = message;
  els.authToken.value = "";
  els.authWhere.textContent = cfg.hasToken
    ? `Current token comes from ${cfg.tokenSource}. Saved tokens live in ${config.USER_CONFIG_PATH}.`
    : `Saved to ${config.USER_CONFIG_PATH} — outside the extension folder, so it survives reinstalls.`;
  els.authCard.classList.remove("hidden");
}

function hideAuthCard() {
  if (els.authCard) els.authCard.classList.add("hidden");
}

/**
 * Startup check, in the order the editor cares about: is the server there, is our
 * token accepted, are the server's own API keys configured. The token probe runs
 * only when the backend is reachable — a connection error is its own problem and
 * prompting for a token would be misleading.
 */
async function checkBackend() {
  const url = backend.BACKEND_URL;
  let h;
  try {
    h = await backend.health();
  } catch (e) {
    const local = config.current().isLocalBackend;
    toast(
      local
        ? `Backend not reachable at ${url} — start it locally before generating.`
        : `Backend not reachable at ${url}. Check your connection, or that the service is awake.`,
      "err"
    );
    return;
  }

  // /health is unauthenticated by design, so reaching it proves nothing about the
  // token. Probe separately — and only when the server says it requires one.
  if (h.auth_required !== false) {
    try {
      const v = await backend.verifyToken();
      if (!v.ok) {
        showAuthCard(v.reason);
        toast("Backend needs an access token before you can generate.", "err");
        return;
      }
      hideAuthCard();
    } catch (e) {
      // Reachable for /health but not for the probe — report, don't block.
      toast("Could not verify the access token: " + e.message, "warn");
    }
  }

  if (!h.revai_key || !h.claude_key) {
    toast("Backend is up but missing API keys. Set them server-side.", "warn");
  }
}

/** Save the entered token for this machine, then re-run the whole check. */
async function saveAndVerifyToken() {
  const token = (els.authToken.value || "").trim();
  if (!token) {
    els.authMsg.textContent = "Paste the token first.";
    return;
  }
  const saved = config.saveUserToken(token);
  if (!saved.ok) {
    els.authMsg.textContent = "Could not save the token: " + saved.error;
    return;
  }
  els.authMsg.textContent = "Saved. Verifying…";
  try {
    const v = await backend.verifyToken();
    if (v.ok) {
      hideAuthCard();
      toast("Access token accepted.", "ok");
      checkBackend();
    } else {
      els.authMsg.textContent = v.reason;
    }
  } catch (e) {
    els.authMsg.textContent = "Backend not reachable: " + e.message;
  }
}

// ── in-panel updates ─────────────────────────────────────────────────────────
let availableUpdate = null;

async function checkOrInstallUpdate() {
  els.updateBtn.disabled = true;
  try {
    if (!availableUpdate) {
      toast("Checking for updates…", "");
      const info = await updater.checkForUpdate();
      if (!info.available) {
        toast(`ISTV Reel Tool ${info.installed} is up to date. Click Generate the reels to continue.`, "ok");
        return;
      }
      availableUpdate = info;
      els.updateBtn.textContent = `Install ${info.latest}`;
      els.updateBtn.title = `Download and install ISTV Reel Tool ${info.latest} after Premiere closes`;
      toast(`${info.latest} is available. Click Install, then close Premiere to finish the update.`, "ok");
      return;
    }
    toast(`Downloading ${availableUpdate.latest}…`, "");
    const queued = await updater.scheduleUpdate(availableUpdate, (progress) => {
      toast(`Downloading ${availableUpdate.latest}… ${Math.round(progress * 100)}%`, "");
    });
    els.updateBtn.textContent = "Update queued";
    toast(`${queued.version} is ready. Save your project and close Premiere. The update installs after it closes; then reopen Premiere.`, "ok");
  } catch (e) {
    toast("Update failed: " + e.message + " You can still click Generate the reels.", "err");
  } finally {
    if (els.updateBtn.textContent !== "Update queued") els.updateBtn.disabled = false;
  }
}

// ── init ─────────────────────────────────────────────────────────────────────
async function init() {
  renderSteps();
  els.updateBtn.addEventListener("click", checkOrInstallUpdate);
  els.detectBtn.addEventListener("click", detectSource);
  if (els.sequenceSelect) els.sequenceSelect.addEventListener("change", () => loadSequence(els.sequenceSelect.value));
  if (els.audioTrackSelect) els.audioTrackSelect.addEventListener("change", applyAudioTrack);
  if (els.transcriptMode) els.transcriptMode.addEventListener("change", applyTranscriptMode);
  if (els.transcriptFileBtn) els.transcriptFileBtn.addEventListener("click", () => els.transcriptFileInput.click());
  if (els.transcriptFileInput) els.transcriptFileInput.addEventListener("change", loadTranscriptFile);
  els.generateBtn.addEventListener("click", () => generate());
  // "Viral reels": the same run, for a Viral Reels Shoot (rapid-fire Q&A with
  // retakes) — one reel per answer, best takes only. The regular button is unchanged.
  if (els.viralBtn) els.viralBtn.addEventListener("click", () => generate({ viralReels: true }));
  els.buildAllBtn.addEventListener("click", () => buildReels(state.reels));
  els.regenerateBtn.addEventListener("click", () => goToStep(1));
  if (els.sourceDetailToggle) {
    els.sourceDetailToggle.addEventListener("click", () => {
      const showing = els.sourceDetail.classList.toggle("hidden") === false;
      els.sourceDetailToggle.textContent = showing ? "Show less" : "Show more";
    });
  }
  if (els.reelsDetailToggle) {
    els.reelsDetailToggle.addEventListener("click", () => {
      const showing = els.reelsDetail.classList.toggle("hidden") === false;
      els.reelsDetailToggle.textContent = showing ? "Hide reel details" : "Show reel details";
    });
  }
  const srtAllBtn = document.getElementById("srtAllBtn");
  if (srtAllBtn) srtAllBtn.addEventListener("click", () => saveSrts(state.reels));
  if (els.viewTranscriptBtn) els.viewTranscriptBtn.addEventListener("click", openTranscriptModal);
  if (els.smoothBtn) els.smoothBtn.addEventListener("click", makeProxy);
  const closeT = document.getElementById("closeTranscriptBtn");
  if (closeT) closeT.addEventListener("click", closeTranscriptModal);
  const saveTxt = document.getElementById("saveTxtBtn");
  if (saveTxt) saveTxt.addEventListener("click", saveTranscriptTxt);
  if (els.transcriptModal) {
    // Click the dark backdrop (outside the box) to dismiss.
    els.transcriptModal.addEventListener("click", (e) => {
      if (e.target === els.transcriptModal) closeTranscriptModal();
    });
  }
  if (els.stepBackBtn) els.stepBackBtn.addEventListener("click", () => goToStep(currentStep - 1));
  if (els.stepNextBtn) els.stepNextBtn.addEventListener("click", () => goToStep(currentStep + 1));
  if (els.authSaveBtn) els.authSaveBtn.addEventListener("click", saveAndVerifyToken);
  if (els.authHideBtn) els.authHideBtn.addEventListener("click", hideAuthCard);
  if (els.authToken) {
    els.authToken.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveAndVerifyToken();
    });
  }
  document.querySelectorAll(".wdot").forEach((el) => {
    el.addEventListener("click", () => {
      const n = Number(el.dataset.step);
      if (n <= maxUnlockedStep) goToStep(n);
    });
  });
  updateWizardUI();

  // Load the ExtendScript host explicitly (see loadHost) before anything calls it.
  const loaded = await loadHost();
  if (loaded !== "ok") {
    els.hostBadge.textContent = "Host load failed";
    els.hostBadge.classList.add("err");
    els.sourceLine.textContent = "Could not load the Premiere host script: " + loaded;
    toast("Host script failed to load: " + loaded, "err");
    return;
  }

  // Host + backend health.
  const ping = await host("ISTV.ping()");
  if (ping.ok) {
    els.hostBadge.textContent = "Premiere " + (ping.data.version || "").split(" ")[0];
    els.hostBadge.classList.add("ok");
  } else {
    els.hostBadge.textContent = "Host error";
    els.hostBadge.classList.add("err");
  }
  checkBackend();

  // Confirm the auto-detected sequence preset (helps diagnose framing issues).
  // Captions need no template file anymore — see buildXmlForReel.
  console.log("[ISTV] vertical preset:", VERTICAL_PRESET || "(none)");

  await detectSource();

  // Restore last run's reels so the editor can rebuild without re-transcribing.
  // Only when they were cut from exactly what is selected now: the same audio
  // and the same picture layout (see reelsKey). If last run used a different
  // audio track of this sequence, select that track again first.
  const cached = loadCache();
  if (cached && cached.source && sourceIsSequence() && cached.source.kind === "sequence" &&
      cached.source.sequenceId === state.source.sequenceId &&
      cached.source.audioTrackIndex !== state.source.audioTrackIndex &&
      hasOption(els.audioTrackSelect, cached.source.audioTrackIndex)) {
    els.audioTrackSelect.value = String(cached.source.audioTrackIndex);
    applyAudioTrack();
  }
  if (cached && cached.source && Array.isArray(cached.reels) && cached.reels.length &&
      state.source && cached.sourceFingerprint && cached.sourceFingerprint === reelsKey()) {
    // A fresh Premiere session has none of last run's sequences, so clear the
    // built flags — Build will recreate them on demand.
    state.reels = cached.reels.map((r) => ({ ...r, built: false, sequenceName: "" }));
    renderReels();
    maxUnlockedStep = 3;
    goToStep(3);
    toast(`Restored ${state.reels.length} reels from your last run. Click Build the reels, or Generate again to refresh.`, "ok");
  }
  const updateStatus = updater.consumeUpdateStatus();
  if (updateStatus) toast(updateStatus, updateStatus.startsWith("Update failed") ? "err" : "ok");
}

// ── source: which sequence, which audio track, which transcript ──────────────

// Sequences this panel builds. They are hidden from the picker, and never
// auto-selected: after a build the newest reel is the active sequence.
const GENERATED_SEQUENCE_RE = /^(Reel \d+ - |VRL-\d+-|Captions \()/;

function sourceIsSequence() {
  return !!(state.source && state.source.kind === "sequence");
}

function transcriptFromFile() {
  return !!(els.transcriptMode && els.transcriptMode.value === "file");
}

function hasOption(select, value) {
  return !!select && Array.prototype.some.call(select.options, (o) => o.value === String(value) && !o.disabled);
}

function statFile(p) {
  return fs.statSync(p);
}

/** Cache key for the transcript: follows the audio that would be transcribed. */
function transcriptKey() {
  if (!state.source) return "";
  if (sourceIsSequence()) return "seq-" + timeline.planFingerprint(state.source.plan, statFile);
  return sourceFingerprint(state.source.path);
}

/** Cache key for saved reels: the audio AND the picture they were cut from. */
function reelsKey() {
  if (!state.source) return "";
  if (sourceIsSequence()) {
    return "seq-" + timeline.layoutFingerprint(state.source.layout, state.source.audioTrackIndex, statFile);
  }
  return sourceFingerprint(state.source.path);
}

/** Length of the clock the transcript runs on: the sequence, or the single file. */
function timelineSeconds() {
  if (!state.source) return 0;
  if (sourceIsSequence()) return state.source.layout.durationSec;
  return (state.source.meta && state.source.meta.durationSec) || 0;
}

function showSequencePickers(show) {
  if (els.sequenceField) els.sequenceField.classList.toggle("hidden", !show);
  if (els.audioTrackField) els.audioTrackField.classList.toggle("hidden", !show);
}

/** Both generate buttons ("Generate the reels" and "Viral reels") share one state. */
function setGenerateDisabled(disabled) {
  els.generateBtn.disabled = disabled;
  if (els.viralBtn) els.viralBtn.disabled = disabled;
}

/** Generate needs a source and something to transcribe, or a transcript file. */
function updateGenerateEnabled() {
  let ready = !!state.source;
  if (ready && transcriptFromFile()) ready = !!state.importedTranscript;
  else if (ready && sourceIsSequence()) ready = !!(state.source.plan && !state.source.plan.error);
  setGenerateDisabled(!ready);
}

/**
 * Read the project's sequences and select one: the active sequence, unless it
 * is a reel this panel built, in which case the previous choice is kept. The
 * editor can pick any other from the list.
 */
async function detectSource() {
  state.trueFps = null; // a new/different source may have a different real fps — never reuse a stale one
  els.sourceLine.textContent = "Reading the project's sequences…";
  setGenerateDisabled(true);
  const res = await hostCall("listSequences");
  const all = res.ok && res.data && Array.isArray(res.data.sequences) ? res.data.sequences : [];
  if (!all.length) {
    // This Premiere build could not list sequences (or the call failed): keep
    // working the way the panel always has, from one clip on the active timeline.
    return detectSingleClipSource();
  }
  const own = all.filter((q) => !GENERATED_SEQUENCE_RE.test(q.name));
  const shown = own.length ? own : all;
  const previous = state.source && state.source.sequenceId;
  const pick =
    shown.filter((q) => q.active)[0] ||
    shown.filter((q) => q.id === previous)[0] ||
    shown[0];

  els.sequenceSelect.innerHTML = "";
  shown.forEach((q) => {
    const o = document.createElement("option");
    o.value = q.id;
    o.textContent = q.name + (q.active ? "  (active)" : "") + (q.durationSec ? "  ·  " + fmtDur(q.durationSec) : "");
    els.sequenceSelect.appendChild(o);
  });
  els.sequenceSelect.value = pick.id;
  showSequencePickers(true);
  await loadSequence(pick.id);
}

/** Read one sequence's tracks and make it the source. */
async function loadSequence(sequenceId) {
  state.trueFps = null;
  els.sourceLine.textContent = "Reading the sequence…";
  setGenerateDisabled(true);
  const res = await hostCall("getSequenceLayout", { sequenceId });
  if (!res.ok) {
    state.source = null;
    fillAudioTracks(null);
    els.sourceLine.textContent = res.error;
    return;
  }
  const layout = timeline.normalizeLayout(res.data);
  const primary = timeline.primaryPicturePath(layout);
  if (!primary) {
    state.source = null;
    fillAudioTracks(null);
    els.sourceLine.textContent =
      `"${layout.name}" has no video clip that points to a media file. Choose the sequence that holds the raw footage.`;
    return;
  }
  let meta = { fps: 30, width: 1920, height: 1080, durationSec: 0 };
  let probeError = "";
  try {
    meta = await ffmpeg.probe(primary);
  } catch (e) {
    probeError = e.message;
  }
  state.source = {
    kind: "sequence",
    name: layout.name,
    path: primary,
    meta,
    probeError,
    sequenceId: layout.id || String(sequenceId),
    sequenceName: layout.name,
    layout,
    audioTrackIndex: -1,
    plan: null,
  };
  fillAudioTracks(layout);
  applyAudioTrack();
}

/** Fill the audio-track picker (A1, A2, …) and preselect the fullest track. */
function fillAudioTracks(layout) {
  els.audioTrackSelect.innerHTML = "";
  if (!layout) return;
  timeline.audioTrackSummaries(layout).forEach((t) => {
    const o = document.createElement("option");
    o.value = String(t.index);
    const bits = [t.label];
    if (!t.clipCount) bits.push("empty");
    else if (!t.usableCount) bits.push("no readable clips");
    else {
      bits.push(t.usableCount === 1 ? "1 clip" : t.usableCount + " clips");
      bits.push(fmtDur(t.coveredSec));
      bits.push(t.files[0] + (t.files.length > 1 ? ` +${t.files.length - 1}` : ""));
    }
    if (t.muted) bits.push("muted");
    o.textContent = bits.join("  ·  ");
    o.disabled = !t.usableCount;
    els.audioTrackSelect.appendChild(o);
  });
  const best = timeline.defaultAudioTrack(layout);
  if (best >= 0) els.audioTrackSelect.value = String(best);
}

/** Apply the picked audio track: work out what would be read, and say so. */
function applyAudioTrack() {
  if (!sourceIsSequence()) return;
  const src = state.source;
  const idx = parseInt(els.audioTrackSelect.value, 10);
  src.audioTrackIndex = Number.isFinite(idx) ? idx : -1;
  src.plan = timeline.audioPlan(src.layout, src.audioTrackIndex);
  renderSourceLine();
  refreshTranscriptAvailability();
  updateGenerateEnabled();
}

/** The summary under the pickers: what is cut, what is transcribed, and any problem. */
function renderSourceLine() {
  const src = state.source;
  if (!src) return;
  const meta = src.meta || {};
  const lines = [
    `<b>${escapeHtml(src.name)}</b> · ${meta.width}×${meta.height} · ${meta.fps}fps · ${fmtDur(timelineSeconds())}`,
  ];
  if (sourceIsSequence()) {
    const picture = timeline.pictureClips(src.layout);
    const files = [];
    picture.forEach((c) => {
      const b = base(c.mediaPath);
      if (files.indexOf(b) === -1) files.push(b);
    });
    lines.push(
      `<span class="small">Picture: V${timeline.pictureTrackIndex(src.layout) + 1} · ` +
        escapeHtml(files.slice(0, 2).join(", ") + (files.length > 2 ? ` +${files.length - 2} more` : "")) +
        `</span>`
    );
    const plan = src.plan;
    const label = "A" + (src.audioTrackIndex + 1);
    if (plan && plan.error) {
      lines.push(`<span class="small warn">${escapeHtml(plan.error)}</span>`);
    } else if (plan) {
      lines.push(`<span class="small">Audio ${label}: ${escapeHtml(timeline.describePlan(plan))}</span>`);
      if (plan.skipped.length) {
        const first = plan.skipped[0];
        lines.push(
          `<span class="small warn">${plan.skipped.length} clip(s) on ${label} cannot be read and will be silent ` +
            `(${escapeHtml(first.name)} ${escapeHtml(first.reason)}).</span>`
        );
      }
      const pictureFiles = picture.map((c) => c.mediaPath.replace(/\\/g, "/").toLowerCase());
      const separate = plan.items.some((it) => pictureFiles.indexOf(it.mediaPath.replace(/\\/g, "/").toLowerCase()) === -1);
      if (separate) {
        lines.push(
          `<span class="small">This audio is a separate file from the picture. Each reel gets it on its own audio track, under the picture clip's own audio.</span>`
        );
      }
    }
  } else {
    lines.push(`<span class="small">${escapeHtml(src.path)}</span>`);
  }
  if (src.probeError) lines.push(`<span class="small">(probe failed: ${escapeHtml(src.probeError)})</span>`);
  els.sourceLine.innerHTML = lines.join("<br/>");
}

/**
 * Single-clip fallback, exactly as the panel worked before sequences could be
 * picked: the selected (or longest) video clip on the active sequence, its
 * whole file transcribed, reel times on that file's clock.
 */
async function detectSingleClipSource() {
  showSequencePickers(false);
  els.sourceLine.textContent = "Detecting active sequence…";
  const res = await hostCall("getActiveSource");
  if (!res.ok) {
    state.source = null;
    els.sourceLine.textContent = res.error;
    setGenerateDisabled(true);
    return;
  }
  els.sourceLine.textContent = "Probing " + res.data.name + "…";
  let meta = { fps: 30, width: 1920, height: 1080, durationSec: 0 };
  let probeError = "";
  try {
    meta = await ffmpeg.probe(res.data.path);
  } catch (e) {
    probeError = e.message;
  }
  state.source = { kind: "file", ...res.data, meta, probeError };
  renderSourceLine();
  refreshTranscriptAvailability();
  updateGenerateEnabled();
}

/** Show or hide the transcript-file row when the Transcript choice changes. */
function applyTranscriptMode() {
  if (els.transcriptFileRow) els.transcriptFileRow.classList.toggle("hidden", !transcriptFromFile());
  updateGenerateEnabled();
}

/** Read a transcript file the editor chose, so this run skips transcription. */
function loadTranscriptFile(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    if (fs.statSync(file.path).size > 80 * 1024 * 1024) throw new Error("the file is too large to be a transcript.");
    const parsed = transcriptImport.parseTranscript(fs.readFileSync(file.path, "utf8"), { fileName: file.path });
    const t = parsed.transcript;
    state.importedTranscript = { transcript: t, format: parsed.format, fileName: base(file.path) };
    const warning = transcriptImport.durationWarning(t, timelineSeconds());
    els.transcriptFileLine.textContent =
      `${base(file.path)} · ${t.word_count} words · ${fmtDur(t.duration)} · ${parsed.format}` +
      (warning ? " — " + warning : "");
    state.transcript = t;
    showTranscriptButton(true);
    if (warning) toast(warning, "warn");
    else toast("Transcript loaded. Click Generate the reels.", "ok");
  } catch (err) {
    state.importedTranscript = null;
    els.transcriptFileLine.textContent = "";
    toast("Could not use this transcript: " + err.message, "err");
  }
  updateGenerateEnabled();
}

/** If a saved transcript exists for the current source, load it and reveal the
 *  "View transcript" button — so you can read it (and skip Rev.ai) without
 *  regenerating. Called whenever the source is (re)detected. */
function refreshTranscriptAvailability() {
  if (!state.source || !state.source.path) {
    showTranscriptButton(false);
    return;
  }
  if (transcriptFromFile() && state.importedTranscript) return; // the editor's file is the transcript
  const fp = transcriptKey();
  state.sourceFingerprint = fp;
  const cached = loadTranscriptCache(fp);
  state.transcript = cached || null;
  showTranscriptButton(!!cached);
}

function showTranscriptButton(show) {
  if (!els.viewTranscriptBtn) return;
  els.viewTranscriptBtn.classList.toggle("hidden", !show);
}

// ── generate: audio → transcribe → select ──────────────────────────────────────
// viralReels: "Viral reels" — a Viral Reels Shoot: questions detected from the transcript, one reel per question.
async function generate({ viralReels = false } = {}) {
  if (!state.source) return;
  if (viralReels && !els.speaker.value.trim()) {
    // Asked for before anything is spent: the name goes into every reel's label.
    toast("Type the client's name in Speaker name first. It goes into every viral reel's label.", "warn");
    if (els.speaker.focus) els.speaker.focus();
    return;
  }
  setGenerateDisabled(true);
  maxUnlockedStep = Math.max(maxUnlockedStep, 2);
  goToStep(2);
  STEPS.forEach((s) => stepState(s.key, ""));
  els.toast.classList.add("hidden");

  try {
    stepState("source", "done");

    // Key the transcript to the audio being transcribed, so it can be reused: the
    // chosen track's clips and files for a sequence, path+size+mtime for a file.
    const fp = transcriptKey();
    state.sourceFingerprint = fp;
    const useFile = transcriptFromFile();
    const forceRetranscribe = !!(els.forceTranscribe && els.forceTranscribe.checked);
    const cachedTranscript = useFile || forceRetranscribe ? null : loadTranscriptCache(fp);

    let transcript;
    if (useFile) {
      // The editor supplied the transcript: nothing is extracted, uploaded or transcribed.
      if (!state.importedTranscript) throw new Error("Choose a transcript file first, or switch Transcript back to transcribing.");
      transcript = state.importedTranscript.transcript;
      stepState("extract", "done");
      stepState("upload", "done");
      stepState("transcribe", "done");
      pipeMsg(
        `Using ${state.importedTranscript.fileName} (${transcript.word_count} words, ${state.importedTranscript.format}) — transcription skipped.`
      );
    } else if (cachedTranscript) {
      // Same file as a previous run → reuse the saved Rev.ai transcript and skip
      // extract/upload/transcribe entirely (no Rev.ai cost, no wait).
      transcript = cachedTranscript;
      stepState("extract", "done");
      stepState("upload", "done");
      stepState("transcribe", "done");
      const wc = cachedTranscript.word_count || (cachedTranscript.words || []).length;
      pipeMsg(`Loaded saved transcript (${wc} words) — skipped re-transcribing. Tick "Re-transcribe" to force a fresh run.`);
    } else {
      // 1) Extract compressed audio from the master.
      stepState("extract", "active");
      pipeMsg("Extracting mono 16 kHz MP3 (only audio ever leaves the machine)…");
      const onProgress = (p) => stepState("extract", "active", p);
      const audio = sourceIsSequence()
        ? await ffmpeg.extractTrackAudio(state.source.plan, { onProgress })
        : await ffmpeg.extractCompressedAudio(state.source.path, { onProgress });
      stepState("extract", "done");

      // 2) Upload + transcribe.
      stepState("upload", "active");
      const { job_id } = await backend.uploadAudio(audio.path, {
        onProgress: (p) => stepState("upload", "active", p),
      });
      stepState("upload", "done");
      stepState("transcribe", "active");
      const tScript = await backend.pollJob(job_id, {
        onStatus: (s) => {
          pipeMsg(s.message || "Transcribing…");
          if (s.elapsed) stepState("transcribe", "active");
        },
      });
      transcript = tScript.transcript;
      if (!backend.hasTranscriptWords(transcript)) {
        throw new Error(
          "Transcription returned no spoken words. Check that the audio track you picked carries the speech (try another track), then tick Re-transcribe and try again."
        );
      }
      stepState("transcribe", "done");
      try {
        fs.unlinkSync(audio.path);
      } catch (e) {}

      // Save the transcript so a re-run of this exact file skips Rev.ai next time.
      if (saveTranscriptCache(fp, transcript)) {
        pipeMsg("Transcript saved — re-runs of this file will skip transcription.");
      }
    }

    // Keep the transcript for the viewer + enable the "View transcript" button.
    state.transcript = transcript;
    showTranscriptButton(true);

    // 3) Claude reel selection.
    stepState("select", "active");
    pipeMsg(viralReels ? "Finding the questions and choosing the best take of each…" : "Selecting reels…");
    const name = els.speaker.value.trim();
    const num = Math.max(1, Math.min(20, parseInt(els.numReels.value, 10) || 10));
    const analysis = await backend.selectReels(transcript, name, num, {
      onStatus: (s) => pipeMsg(s.message || "Selecting…"),
      twoPerson: Boolean(els.twoPerson && els.twoPerson.checked),
      viralReels,
    });
    stepState("select", "done");
    // A backend that predates "Viral reels" ignores the flag and returns regular reels.
    const viralNotApplied = viralReels && !(analysis && analysis.viral_reels);

    state.analysis = analysis;
    state.reels = normalizeReels(analysis, { viral: viralReels && !viralNotApplied, client: name });
    renderReels();
    saveCache();
    maxUnlockedStep = 3;
    goToStep(3);
    pipeMsg(`${state.reels.length} reels selected. Review, then build in Premiere.`);
    if (viralNotApplied) {
      toast("The backend has not been updated for Viral reels yet, so these are regular reels.", "warn");
    } else {
      toast(viralReels ? "Viral reels ready. Click Build the Reels." + viralSummary(analysis, name) + (await cameraRateNote()) : "Reels ready. Click Build the Reels.", "ok");
    }
  } catch (e) {
    const active = els.steps.querySelector(".active");
    if (active) active.classList.replace("active", "err");
    pipeMsg("");
    // A token that was valid at startup can be rotated or revoked mid-run. The
    // backend errors carry the status code in their message (see backend.js), so
    // surface the token prompt instead of a bare "Failed: Backend 401".
    if (/\b40[13]\b/.test(e.message)) {
      showAuthCard("The backend rejected the access token mid-run. It may have been rotated.");
      toast("Access token rejected — enter a current one.", "err");
    } else {
      toast("Failed: " + e.message, "err");
    }
  } finally {
    setGenerateDisabled(false);
  }
}

// ── normalize analysis reels for display + build ────────────────────────────────
function normalizeReels(analysis, { viral = false, client = "" } = {}) {
  const reels = Array.isArray(analysis && analysis.reels) ? analysis.reels : [];
  return reels.map((r, i) => {
    const sheet = Array.isArray(r.editor_cut_sheet) ? r.editor_cut_sheet : [];
    let segments = sheet
      .map((row) => ({
        startSec: num(row.start_time_seconds),
        endSec: num(row.end_time_seconds),
        role: String(row.role || "BODY").toUpperCase(),
        order: num(row.order),
      }))
      .filter((s) => s.endSec > s.startSec)
      // Viral reels play in the order they were chosen: a hook pulled from later stays first.
      .sort((a, b) => (viral && a.order - b.order) || a.startSec - b.startSec)
      .map(({ startSec, endSec, role }) => ({ startSec, endSec, role }));
    // Cuts sit on whole frames of this footage (23.976, 25, 29.97...).
    if (viral) segments = timeline.snapSpans(segments, state.source && state.source.meta && state.source.meta.fps);
    if (!segments.length) {
      const a = num(r.start_time_seconds);
      segments = [{ startSec: a, endSec: num(r.end_time_seconds, a + 30), role: "HOOK" }];
    }

    // With a sequence as the source, the times above are on the sequence clock.
    // Map each span to the picture file under it. `segments` stays in sequence
    // time (captions are timed against it) but is re-cut to exactly the pieces
    // that have picture, so captions and picture stay the same length;
    // `buildSegments` is the same pieces in each file's own time, for the host.
    let buildSegments = null;
    let lostSec = 0;
    if (sourceIsSequence()) {
      const mapped = timeline.mapSpans(segments, state.source.layout, { audioTrackIndex: state.source.audioTrackIndex });
      lostSec = mapped.lostSec;
      buildSegments = mapped.pieces.map((p) => ({
        startSec: p.srcStartSec,
        endSec: p.srcEndSec,
        role: p.role,
        sourcePath: p.sourcePath,
        audio: p.audio,
      }));
      if (mapped.pieces.length) segments = timeline.captionSegments(mapped.pieces);
    }
    const durationSec = segments.reduce((t, s) => t + (s.endSec - s.startSec), 0);

    // The JSON caption master (§2) — the editable source of truth. Built from
    // the same word timeline as captionBlocks, but grouped at sentence/pause/
    // size boundaries rather than a fixed word-chunk size, since this is what
    // an editor reviews and edits, not what gets "popped" one MOGRT at a time.
    const doc = captionDoc.docFromReel(r, segments, {
      sequenceName: "",
      fps: (state.source && state.source.meta && state.source.meta.fps) || 0,
      templateId: captionTemplates.DEFAULT_TEMPLATE_ID,
    });

    // Karaoke-style MOGRT pop blocks are generated from the doc, chunk size
    // is template-driven (§5/§7b) — see buildCaptionBlocksForTemplate.
    const captionBlocks = buildCaptionBlocksForTemplate(doc, doc.templateId);

    return {
      id: num(r.id, i + 1),
      index: i + 1,
      rank: num(r.rank, i + 1),
      title: String(r.title || `Reel ${i + 1}`),
      viral,
      label: viral ? viralDoc.reelLabel(r, i + 1, client) : "", // names the sequence, SRT and question document row
      caption: String(r.caption || ""),
      hashtags: Array.isArray(r.hashtags) ? r.hashtags : [],
      whyItWorks: String(r.why_it_works || r.theme || ""),
      spokenHook: String(r.spoken_hook || ""),
      checks: pictureChecks(buildSegments, lostSec).concat(viral && Array.isArray(r.review_notes) ? r.review_notes : []),
      segments,
      buildSegments, // null for a single-file source: the host then cuts `segments` from that file
      durationSec: Math.round(durationSec * 10) / 10,
      captionBlocks,
      captionDoc: doc,
      captionValidation: captionDoc.validateDoc(doc),
      _raw: r, // keep the analysis reel so the caption panel's Regenerate can rebuild the doc from scratch
      sequenceName: "", // set once built in Premiere
      built: false,
    };
  });
}

/** Where Cam B's 9:16 slice sits in its wide frame: 0 left edge, 1 right edge. */
function camBCrop() {
  const v = els.camBCrop ? parseFloat(els.camBCrop.value) : 50;
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) / 100 : 0.5;
}

/** The two camera tracks viral reels switch between, or [] when there is only one. */
function viralCameras() {
  return sourceIsSequence() ? timeline.cameraTracks(state.source.layout) : [];
}

/** A line for the toast when Cam A and Cam B were recorded at different frame rates, or "". */
async function cameraRateNote() {
  try {
    const layout = state.source.layout;
    const files = viralCameras().map((i) => layout.videoTracks.filter((t) => t.index === i)[0].clips.filter((c) => !timeline.clipProblem(c))[0].mediaPath);
    if (files.length < 2) return "";
    const [a, b] = (await Promise.all(files.map((f) => ffmpeg.probe(f)))).map((m) => m.fps);
    if (Math.abs(timeline.exactFps(a) - timeline.exactFps(b)) < 0.01) return "";
    return ` Cam A is ${a} fps and Cam B is ${b} fps: the reels run at Cam A's rate, so check that Cam B moves smoothly and stays in sync.`;
  } catch (e) {
    return ""; // the check is a courtesy: never hold up the reels for it
  }
}

/** Save the question document next to the footage. Returns the lines to add to the toast. */
function viralSummary(analysis, client) {
  let text = "";
  const asked = (analysis.questions || []).length;
  if (asked) text += ` ${asked} questions found, ${state.reels.length} reels.`;
  try {
    const dir = path.join(path.dirname((state.source && state.source.path) || os.tmpdir()), "ISTV_Viral_Reels");
    fs.mkdirSync(dir, { recursive: true });
    const used = state.reels.map((r) => r._raw.question_id);
    const doc = viralDoc.questionDoc({
      client,
      reels: state.reels.map((r) => ({
        label: r.label,
        question: r._raw.question || "",
        textHook: r._raw.question_label || r._raw.question || "", // as asked, never rewritten
        durationSec: r.durationSec,
        startSec: r.segments.length ? Math.min(...r.segments.map((s) => s.startSec)) : 0,
        notes: r.checks,
      })),
      unused: (analysis.questions || []).filter((q) => used.indexOf(q.id) === -1).filter((q) => q.question)
        .map((q) => `${q.question}: ${q.skip_reason || "no reel was returned, check the footage"}`),
    });
    const file = path.join(dir, `${viralDoc.clip(client, 40) || "Client"} - Viral Reels Questions.docx`);
    fs.writeFileSync(file, doc);
    text += ` Question document saved: ${file}.`;
  } catch (e) {
    text += ` The question document could not be saved (${e.message}).`;
  }
  if (viralCameras().length < 2) text += " Only one camera track was found, so there are no camera switches. Put synced Cam A and Cam B on separate video tracks to get them.";
  return text;
}

/** Problems mapping a reel onto the timeline's picture (sequence sources only). */
function pictureChecks(buildSegments, lostSec) {
  if (!buildSegments) return [];
  if (!buildSegments.length) return ["No picture on the timeline under this reel: it cannot be built."];
  if (lostSec > 0.2) return [`${lostSec.toFixed(1)}s of this reel has no picture on the timeline and was left out.`];
  return [];
}

// ── caption document ingest (§3) ────────────────────────────────────────────

/** Import an .srt file from disk as a reel's caption master (line-level — SRT
 *  carries no word timing, so karaoke is unavailable for imported cues until
 *  re-aligned). Replaces the reel's existing captionDoc wholesale. */
function importSrtForReel(reel, filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const doc = captionDoc.srtToDoc(text, {
      sequenceName: reel.sequenceName || "",
      fps: (state.source && state.source.meta && state.source.meta.fps) || 0,
      templateId: (reel.captionDoc && reel.captionDoc.templateId) || captionTemplates.DEFAULT_TEMPLATE_ID,
    });
    reel.captionDoc = doc;
    reel.captionValidation = captionDoc.validateDoc(doc);
    rebuildCaptionBlocks(reel); // imported cues have no word timing — karaoke blocks become empty for them
    return { ok: true, doc };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Best-effort pull-back of an existing caption track (§7c). Expected to
 *  resolve with ok:false and an honest "unsupported" reason on most Premiere
 *  builds — see jsx/captions.jsx pullCaptionTrack for why. */
async function pullCaptionsFromPremiere() {
  const res = await hostCall("pullCaptions");
  if (!res.ok) return { ok: false, warning: res.error || "Pull-back failed." };
  return res.data; // { ok:false, warning } in the expected case
}

function renderReels() {
  els.reelsCard.classList.remove("hidden");
  els.buildAllBtn.disabled = state.reels.length === 0;
  els.reelCount.textContent = state.reels.length;
  els.reels.innerHTML = "";
  state.reels.forEach((reel, i) => {
    const div = document.createElement("div");
    div.className = "reel" + (reel.built ? " built" : "");
    div.id = "reel-" + i;
    div.innerHTML = `
      <div class="head">
        <span class="rank">#${reel.rank}</span>
        <span class="title">${escapeHtml(reel.label || reel.title)}</span>
        <span class="dur">${reel.durationSec}s</span>
      </div>
      ${reel.caption ? `<div class="cap">${escapeHtml(reel.caption)}</div>` : ""}
      ${reel.checks && reel.checks.length ? `<ul class="checks">${reel.checks.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : ""}
      ${reel.hashtags.length ? `<div class="tags">${escapeHtml(reel.hashtags.join(" "))}</div>` : ""}
      ${reel.whyItWorks ? `<div class="why">${escapeHtml(reel.whyItWorks)}</div>` : ""}
      <div class="actions">
        <button class="btn small primary build" title="Create this reel's 9:16 sequence with captions already placed on it">🎬 Build</button>
        <button class="btn small ghost caps${reel.viral ? " hidden" : ""}" title="Review and edit this reel's captions before building">✏️ Captions</button>
        <button class="btn small ghost srt" title="Save this reel's .srt caption file">📝 SRT</button>
        <span class="status"></span>
      </div>`;
    div.querySelector(".build").addEventListener("click", () => buildReels([reel]));
    div.querySelector(".caps").addEventListener("click", () => captionPanel.open(reel));
    div.querySelector(".srt").addEventListener("click", () => saveSrts([reel]));
    els.reels.appendChild(div);
  });
}

// ── build reels inside Premiere ─────────────────────────────────────────────────
async function buildReels(reels) {
  if (!reels.length || !state.source) return;
  // A reel with no picture under it on the timeline has nothing to place.
  reels
    .filter((r) => r.buildSegments && !r.buildSegments.length)
    .forEach((r) => setReelStatus(r, "No picture on the timeline here", "err"));
  reels = reels.filter((r) => !r.buildSegments || r.buildSegments.length);
  if (!reels.length) return;
  els.buildAllBtn.disabled = true;
  reels.forEach((r) => setReelStatus(r, "Building…", ""));
  try {
    // Resolve BEFORE building any caption XML — host.jsx sets the reel
    // sequence to this exact rate too (see getSourceFrameRate/sourceFrameRate),
    // so the caption sequence's baked-in frame numbers and the reel's actual
    // playback rate can never mismatch and drift apart over the reel's length.
    const trueFps = await resolveTrueFps();

    const meta = state.source.meta || {};
    // Cut the whole edit (every video and audio track) when the source is a
    // sequence and the box is ticked; otherwise only the main picture, as before.
    const cutEveryTrack = sourceIsSequence() && !!(els.everyTrack && els.everyTrack.checked);
    // Viral reels switch between Cam A and Cam B when the sequence has both.
    const cams = reels.some((r) => r.viral) ? viralCameras() : [];
    const useCams = (r) => r.viral && cams.length === 2;
    const everyTrackOf = (r) => (cutEveryTrack && !useCams(r) ? timeline.everyTrackPieces(r.segments, state.source.layout) : null);
    const multicamOf = (r) => {
      if (!useCams(r)) return null;
      const layout = state.source.layout;
      const plan = timeline.cameraPlan(r.segments, (r._raw && r._raw.camera_cues) || [], cams, layout, trueFps);
      const pieces = timeline.multicamPieces(r.segments, plan, cams, layout, { audioTrackIndex: state.source.audioTrackIndex, fps: trueFps });
      const frameA = { cropX: 0.5, cropY: 0.5, zoom: 1, srcW: meta.width || 1920, srcH: meta.height || 1080 };
      const frameB = { ...frameA, cropX: camBCrop() };
      return { ...pieces, reframe: pieces.upperIsB ? [frameA, frameB] : [frameB, frameA] };
    };
    const payload = {
      sourceSequenceId: cutEveryTrack || cams.length === 2 ? state.source.sequenceId : "",
      sourcePath: state.source.path,
      canvas: DEFAULT_CANVAS,
      fps: trueFps || (meta.fps && meta.fps > 0 ? meta.fps : 0), // match the reel sequence to the source fps
      presetPath: VERTICAL_PRESET,
      mogrtPath: CAPTION_MOGRT || "", // legacy fallback only — see findCaptionMogrt
      // Captions are placed directly on the sequence as part of the build — no
      // separate "Apply subtitles" step. Karaoke-style pop captions (phrase-by-
      // phrase text — not an in-line word-highlight sweep, which Premiere's
      // scripting API can't do, see jsx/captions.jsx) via FCP XML import
      // (js/premiereXml.js) — no MOGRT file needed, works out of the box.
      captionMode: "karaoke",
      binName: "ISTV Reels",
      reels: reels.map((r) => ({
        id: r.id,
        index: r.index,
        title: r.title,
        label: r.label || "",
        segments: r.buildSegments || r.segments,
        everyTrack: everyTrackOf(r),
        multicam: multicamOf(r),
        reframe: { cropX: 0.5, cropY: 0.5, zoom: 1, srcW: meta.width || 1920, srcH: meta.height || 1080 },
        // Viral reels are built with no subtitles: they are styled later, in Style Studio.
        captionBlocks: r.viral ? [] : r.captionBlocks,
        // Both pre-rendered from the JSON caption master (§2/§6) so Premiere
        // gets exactly what the editor reviewed/edited in the Captions panel,
        // not a re-derivation in ExtendScript. xmlText is the primary path
        // (applyGraphicsXml); srtText is the legacy native-caption-bin fallback.
        srtText: r.viral ? "" : reelToSrt(r),
        xmlText: r.viral ? "" : buildXmlForReel(r, trueFps),
        metadata: {
          title: r.title,
          caption: r.caption,
          hashtags: r.hashtags,
          whyItWorks: r.whyItWorks,
          spokenHook: r.spokenHook,
        },
      })),
    };

    const res = await hostCall("buildReels", payload);

    // Write the full build result (incl. per-reel caption diagnostics) to a temp
    // file for troubleshooting — safe to remove later.
    try {
      fs.writeFileSync(path.join(os.tmpdir(), "istv-reel-tool-lastbuild.json"), JSON.stringify(res, null, 2), "utf8");
    } catch (e) {
      /* non-fatal */
    }

    if (!res.ok) {
      reels.forEach((r) => setReelStatus(r, "Failed", "err"));
      toast("Build failed: " + res.error + (res.detail ? " — " + res.detail : ""), "err");
      return;
    }
    (res.data.built || []).forEach((b, i) => {
      const reel = reels[i];
      if (!reel) return;
      reel.built = !!b.ok;
      if (b.sequenceName) reel.sequenceName = b.sequenceName;
      const status = b.ok ? `✓ Built ${b.sequenceName}` : "Failed: " + (b.error || "unknown");
      setReelStatus(reel, status, b.ok ? "ok" : "err");
      const card = document.getElementById("reel-" + state.reels.indexOf(reel));
      if (card && b.ok) card.classList.add("built");
    });
    const okReels = (res.data.built || []).filter((b) => b && b.ok).length;
    const warns = res.data.warnings || [];
    const captionNote = reels.every((r) => r.viral)
      ? "Viral reels have no subtitles."
      : "Karaoke captions are placed as editable Premiere text graphics.";
    toast(`Built ${okReels} reel sequence(s). ${captionNote}` + (warns[0] ? " " + warns[0] : ""), "ok");
  } catch (e) {
    reels.forEach((r) => setReelStatus(r, "Failed", "err"));
    toast("Build failed: " + e.message, "err");
  } finally {
    els.buildAllBtn.disabled = false;
  }
}

function setReelStatus(reel, text, cls) {
  const idx = state.reels.indexOf(reel);
  const card = document.getElementById("reel-" + idx);
  if (!card) return;
  const st = card.querySelector(".status");
  st.textContent = text;
  st.className = "status " + (cls || "");
}

// ── smooth playback: build + attach a proxy so 4K plays without stutter ─────────
async function makeProxy() {
  if (!state.source || !state.source.path) {
    toast("Detect a source clip first.", "warn");
    return;
  }
  els.smoothBtn.disabled = true;
  toast("Preparing smooth-playback proxy…", "");
  try {
    ensureDir(PROXY_DIR);
    const fp = sourceFingerprint(state.source.path);
    const proxyPath = path.join(PROXY_DIR, fp + ".mp4");
    if (!fs.existsSync(proxyPath) || fs.statSync(proxyPath).size < 1024) {
      await ffmpeg.renderProxy(state.source.path, proxyPath, {
        onProgress: (p) => toast(`Building smooth-playback proxy… ${Math.round(p * 100)}% (one-time)`, ""),
      });
    }
    const res = await hostCall("attachProxy", { sourcePath: state.source.path, proxyPath });
    if (res && res.ok) {
      if (res.data && res.data.autoEnabled) {
        toast("✓ Proxy attached & enabled — 4K should play smoothly now. Exports still use full 4K.", "ok");
      } else {
        toast("✓ Proxy attached. If it's not smooth yet, click 'Toggle Proxies' in the Program monitor (add it via the + button editor). Exports still use full 4K.", "ok");
      }
    } else {
      toast("Proxy attach failed: " + ((res && res.error) || "unknown"), "err");
    }
  } catch (e) {
    toast("Proxy failed: " + e.message, "err");
  } finally {
    els.smoothBtn.disabled = false;
  }
}

// ── SRT export (§6 — spec-clean, generated from the JSON caption master) ────────

/** Export a reel's caption master as .srt, line-wrapped by its active template.
 *  This is the single SRT code path — also the payload source for the native
 *  caption-track push (see buildReels below). */
function reelToSrt(reel) {
  const doc = reel && reel.captionDoc;
  if (!doc || !Array.isArray(doc.cues) || !doc.cues.length) return "";
  const template = captionTemplates.getTemplate(doc.templateId);
  return captionDoc.docToSrt(doc, template);
}

/** Write .srt files for the given reels and open the folder so you can drag them in. */
function saveSrts(reels) {
  if (!reels || !reels.length) return;
  const baseDir = path.join(
    path.dirname((state.source && state.source.path) || os.tmpdir()),
    "ISTV_Captions"
  );
  let written = 0;
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    reels.forEach((r) => {
      const srt = reelToSrt(r);
      if (!srt.trim()) return;
      const safe = String(r.title || "reel").replace(/[\\/:*?"<>|]/g, "").slice(0, 40).trim() || "reel";
      const name = r.label ? `${r.label}.srt` : `Reel_${String(r.index).padStart(2, "0")}_${safe}.srt`;
      fs.writeFileSync(path.join(baseDir, name), srt, "utf8");
      written++;
    });
  } catch (e) {
    toast("Could not write SRT files: " + e.message, "err");
    return;
  }
  revealInFolder(baseDir);
  toast(
    `Saved ${written} SRT file(s) to ${baseDir}. In Premiere: File ▸ Import the .srt (or drag it), then drop it on the reel's timeline — it becomes an editable caption track.`,
    "ok"
  );
}

// ── transcript & subtitles viewer ──────────────────────────────────────────────
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ":" + String(s).padStart(2, "0");
}

/** Turn the Rev.ai word list into readable text, grouped into speaker turns. */
function transcriptToText(t) {
  const words = t && Array.isArray(t.words) ? t.words : [];
  if (!words.length) return "(no transcript words available)";
  const lines = [];
  let curSpk = null;
  let startSec = 0;
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const who = curSpk != null ? " · Speaker " + curSpk : "";
    lines.push("[" + fmtClock(startSec) + who + "]  " + buf.join(" "));
    buf = [];
  };
  words.forEach((w) => {
    const spk = w.speaker != null ? w.speaker : 0;
    const ws = num(w.start != null ? w.start : w.time);
    if (curSpk === null) {
      curSpk = spk;
      startSec = ws;
    } else if (spk !== curSpk) {
      flush();
      curSpk = spk;
      startSec = ws;
    }
    const word = String(w.word || "").trim();
    if (word) buf.push(word);
  });
  flush();
  return lines.join("\n\n");
}

function openTranscriptModal() {
  if (!els.transcriptModal || !els.transcriptBody) return;
  const t = state.transcript;
  if (!t) {
    toast("No transcript yet — click Generate first.", "warn");
    return;
  }
  const dur = t.duration ? " · " + fmtClock(t.duration) : "";
  const wc = t.word_count || (t.words || []).length;
  const parts = [];
  parts.push(
    '<div class="tsec"><div class="tsec-h">Transcription' +
      dur +
      " · " +
      wc +
      ' words</div><div class="tbody">' +
      escapeHtml(transcriptToText(t)) +
      "</div></div>"
  );
  if (state.reels && state.reels.length) {
    const subs = state.reels
      .map((r) => {
        const srt = (reelToSrt(r) || "").trim();
        return (
          '<div class="sub-reel"><div class="sub-h">#' +
          r.rank +
          "  " +
          escapeHtml(r.title) +
          " · " +
          r.durationSec +
          's</div><div class="tbody">' +
          escapeHtml(srt || "(no captions)") +
          "</div></div>"
        );
      })
      .join("");
    parts.push('<div class="tsec"><div class="tsec-h">Subtitles per reel (' + state.reels.length + ")</div>" + subs + "</div>");
  } else {
    parts.push('<div class="tsec"><div class="tsec-h">Subtitles</div><div class="tbody">Generate reels to see per-reel subtitles here.</div></div>');
  }
  els.transcriptBody.innerHTML = parts.join("");
  els.transcriptModal.classList.remove("hidden");
}

function closeTranscriptModal() {
  if (els.transcriptModal) els.transcriptModal.classList.add("hidden");
}

/** Save the full transcription (+ per-reel subtitles) as a .txt next to the source. */
function saveTranscriptTxt() {
  const t = state.transcript;
  if (!t) {
    toast("No transcript to save yet.", "warn");
    return;
  }
  const baseDir = path.join(path.dirname((state.source && state.source.path) || os.tmpdir()), "ISTV_Captions");
  const stem = state.source ? base(state.source.path).replace(/\.[^.]+$/, "") : "transcript";
  const out = ["TRANSCRIPTION", "", transcriptToText(t)];
  if (state.reels && state.reels.length) {
    out.push("", "========================================", "SUBTITLES PER REEL");
    state.reels.forEach((r) => {
      out.push("", "#" + r.rank + "  " + String(r.title || "") + " (" + r.durationSec + "s)", (reelToSrt(r) || "").trim());
    });
  }
  let file;
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    file = path.join(baseDir, stem + "_transcript.txt");
    fs.writeFileSync(file, out.join("\n"), "utf8");
  } catch (e) {
    toast("Could not save transcript: " + e.message, "err");
    return;
  }
  revealInFolder(baseDir);
  toast("Saved transcript to " + file, "ok");
}

// ── utils ────────────────────────────────────────────────────────────────────
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function base(p) {
  const s = String(p || "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}
function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ":" + String(s).padStart(2, "0");
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

window.addEventListener("DOMContentLoaded", init);
