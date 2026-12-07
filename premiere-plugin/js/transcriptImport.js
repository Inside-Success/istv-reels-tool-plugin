"use strict";

/**
 * Read a transcript file the editor supplies, so a session can skip Rev.ai.
 *
 * Reel cuts are word-accurate, so the file must carry a start and end time for
 * every word. Accepted, all JSON:
 *
 *   1. This tool's own transcript   { words: [{ word, start, end, speaker }] }
 *      (what the panel saves under ~/.istv-reel-tool/transcripts and what the
 *      CLI writes as transcript.json)
 *   2. Rev.ai JSON                  { monologues: [{ speaker, elements: [...] }] }
 *   3. Segment/word JSON            { segments: [{ speaker, words: [...] }] }
 *      with each word as { text|word, start, end } or { text, start, duration }.
 *      This is the shape of Premiere Pro's exported transcript and of Whisper's
 *      word-level JSON.
 *
 * SRT, VTT and plain text are refused with an explanation: they time whole
 * lines, and a cut placed from a guessed word time lands mid-word.
 *
 * The output is exactly what the backend's /select expects and what Rev.ai
 * transcription produces: { words, duration, word_count, full_text }.
 */

const NON_SPEECH_TAG = /^[<\[(].+[>\])]$/; // <laugh>, [music], (inaudible)
const PUNCT_ONLY = /^[.,!?;:…\-–—"'()\[\]]+$/;

function num(v, d = NaN) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function firstDefined(obj, keys) {
  for (let i = 0; i < keys.length; i++) {
    const v = obj[keys[i]];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/** Collects raw word tokens and turns them into the tool's word list. */
function createCollector() {
  const words = [];
  const speakers = new Map(); // any speaker label -> small integer, in order of appearance

  function speakerId(label) {
    const key = label === undefined || label === null ? "0" : String(label);
    if (!speakers.has(key)) {
      const asInt = /^\d+$/.test(key) ? parseInt(key, 10) : NaN;
      const taken = Array.from(speakers.values());
      speakers.set(key, Number.isFinite(asInt) && taken.indexOf(asInt) === -1 ? asInt : nextFree(taken));
    }
    return speakers.get(key);
  }
  function nextFree(taken) {
    let n = 0;
    while (taken.indexOf(n) !== -1) n++;
    return n;
  }

  return {
    /** Attach punctuation to the previous word, as the backend does for Rev.ai. */
    punct(text) {
      const t = String(text || "").trim();
      if (t && words.length) words[words.length - 1].word += t;
    },
    add(text, start, end, speaker, confidence) {
      const token = String(text === undefined || text === null ? "" : text).trim();
      if (!token || NON_SPEECH_TAG.test(token)) return;
      if (PUNCT_ONLY.test(token)) {
        this.punct(token);
        return;
      }
      const s = num(start);
      if (!Number.isFinite(s)) return; // a word with no time cannot be cut on
      words.push({
        word: token,
        start: s,
        end: num(end, s),
        confidence: num(confidence, 1),
        speaker: speakerId(speaker),
      });
    },
    finish() {
      words.sort((a, b) => a.start - b.start);
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (!(w.end > w.start)) {
          const next = i + 1 < words.length ? words[i + 1].start : w.start + 0.3;
          w.end = Math.max(w.start + 0.05, Math.min(next - 0.02, w.start + 1.0));
        }
        w.start = Math.max(0, w.start);
        w.index = i;
      }
      return {
        words,
        full_text: words.map((w) => w.word).join(" "),
        duration: words.length ? words[words.length - 1].end : 0,
        word_count: words.length,
      };
    },
  };
}

function fromOwnFormat(obj) {
  const c = createCollector();
  obj.words.forEach((w) => {
    if (!w || typeof w !== "object") return;
    c.add(
      firstDefined(w, ["word", "text", "value"]),
      firstDefined(w, ["start", "time", "ts"]),
      firstDefined(w, ["end", "end_ts"]),
      w.speaker,
      w.confidence
    );
  });
  return c.finish();
}

function fromRevAi(obj) {
  const c = createCollector();
  obj.monologues.forEach((mono) => {
    (Array.isArray(mono && mono.elements) ? mono.elements : []).forEach((el) => {
      if (!el) return;
      if (el.type === "punct") c.punct(el.value);
      else if (el.type === "text") c.add(el.value, el.ts, el.end_ts, mono.speaker, el.confidence);
    });
  });
  return c.finish();
}

function fromSegments(obj) {
  const c = createCollector();
  let sawWords = false;
  obj.segments.forEach((seg) => {
    if (!seg || !Array.isArray(seg.words)) return;
    seg.words.forEach((w) => {
      if (!w || typeof w !== "object") return;
      sawWords = true;
      const text = firstDefined(w, ["text", "word", "value"]);
      const type = String(w.type || "").toLowerCase();
      if (type.indexOf("punct") === 0) {
        c.punct(text);
        return;
      }
      const start = num(firstDefined(w, ["start", "ts", "time"]));
      let end = num(firstDefined(w, ["end", "end_ts"]));
      if (!Number.isFinite(end) && Number.isFinite(num(w.duration))) end = start + num(w.duration);
      c.add(text, start, end, firstDefined(w, ["speaker"]) !== undefined ? w.speaker : seg.speaker, w.confidence);
    });
  });
  return sawWords ? c.finish() : null;
}

const NEEDS_WORD_TIMES =
  "Reel cuts need a start and end time for every word. Use a word-level JSON transcript " +
  "(this tool's saved transcript, a Rev.ai JSON, or a transcript exported from Premiere as JSON).";

/**
 * Parse transcript file text. Returns { transcript, format } or throws an
 * Error whose message can be shown to the editor as-is.
 */
function parseTranscript(text, { fileName } = {}) {
  const raw = String(text || "").replace(/^\uFEFF/, "").trim();
  const ext = String(fileName || "").toLowerCase().split(".").pop();
  if (!raw) throw new Error("The transcript file is empty.");
  if (ext === "srt" || ext === "vtt" || /^WEBVTT/.test(raw) || /^\d+\s*\r?\n\d\d:\d\d:\d\d[,.]\d+\s+-->/.test(raw)) {
    throw new Error("Subtitle files (SRT/VTT) time whole lines, not words. " + NEEDS_WORD_TIMES);
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error("This file is not JSON. " + NEEDS_WORD_TIMES);
  }
  if (!obj || typeof obj !== "object") throw new Error("This JSON is not a transcript. " + NEEDS_WORD_TIMES);
  if (obj.transcript && typeof obj.transcript === "object" && !Array.isArray(obj.transcript)) obj = obj.transcript;

  let transcript = null;
  let format = "";
  if (Array.isArray(obj.words)) {
    transcript = fromOwnFormat(obj);
    format = "ISTV Reel Tool transcript";
  } else if (Array.isArray(obj.monologues)) {
    transcript = fromRevAi(obj);
    format = "Rev.ai JSON";
  } else if (Array.isArray(obj.segments)) {
    transcript = fromSegments(obj);
    format = "segment/word JSON";
    if (!transcript) {
      throw new Error("This transcript has segments but no per-word times. " + NEEDS_WORD_TIMES);
    }
  } else {
    throw new Error("Could not recognise this transcript's layout. " + NEEDS_WORD_TIMES);
  }
  if (!transcript.words.length) {
    throw new Error("No timed words were found in this transcript. " + NEEDS_WORD_TIMES);
  }
  return { transcript, format };
}

/**
 * Compare an imported transcript with the timeline it will be cut against.
 * Returns a warning string, or "" when the lengths are consistent.
 */
function durationWarning(transcript, timelineSec) {
  const t = num(transcript && transcript.duration, 0);
  const s = num(timelineSec, 0);
  if (!t || !s) return "";
  if (t > s + 2) {
    return (
      `The transcript runs to ${Math.round(t)}s but the sequence is ${Math.round(s)}s long. ` +
      "It may belong to a different sequence, or to a source file and not this timeline."
    );
  }
  if (t < s * 0.5) {
    return `The transcript ends at ${Math.round(t)}s, well before the end of the ${Math.round(s)}s sequence. Check it is the right file.`;
  }
  return "";
}

module.exports = { parseTranscript, durationWarning };
