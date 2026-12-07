"use strict";

/**
 * Sequence layout maths — pure functions, no Premiere and no FFmpeg.
 *
 * The panel used to work from ONE media file: the longest clip on the active
 * sequence. Everything (transcript, reel cut times) was in that file's time.
 * Now the editor picks a sequence and one of its audio tracks, so the
 * transcript and the reel cut times are in SEQUENCE time, and this module is
 * what turns sequence time back into "which file, from where to where":
 *
 *   audioPlan()  which pieces of which files make up the chosen audio track,
 *                and where each sits on the timeline   -> js/ffmpeg.js builds
 *                                                         the audio to transcribe
 *   mapSpans()   a reel span in sequence time -> the picture clip(s) under it,
 *                in source time                        -> jsx/host.jsx builds
 *                                                         the reel from those
 *
 * The layout itself comes from jsx/host.jsx getSequenceLayout().
 */

const crypto = require("crypto");

const EPS = 0.02; // seconds: tolerance when comparing clip edges
const MIN_PIECE_SEC = 0.04; // shorter than about a frame: not worth a cut
const MAX_AUDIO_CLIPS = 100; // one FFmpeg command takes every clip as an input

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function baseName(p) {
  const s = String(p || "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}

function normPath(p) {
  return String(p || "").replace(/\\/g, "/").toLowerCase();
}

function normalizeClip(raw) {
  const startSec = num(raw && raw.startSec);
  const endSec = num(raw && raw.endSec);
  const inSec = num(raw && raw.inSec);
  let outSec = num(raw && raw.outSec, inSec + (endSec - startSec));
  if (outSec <= inSec) outSec = inSec + (endSec - startSec);
  const speed = num(raw && raw.speed, 1) || 1;
  return {
    name: String((raw && raw.name) || ""),
    mediaPath: String((raw && raw.mediaPath) || ""),
    startSec,
    endSec,
    inSec,
    outSec,
    speed,
    isSequence: !!(raw && raw.isSequence),
    disabled: !!(raw && raw.disabled),
    // Position in the host's track.clips list (-1 when the host did not say), so a
    // build can take this exact clip, with its project item, from the sequence.
    clipIndex: raw && raw.index != null ? num(raw.index, -1) : -1,
  };
}

function normalizeTrack(raw, i, letter) {
  const clips = (Array.isArray(raw && raw.clips) ? raw.clips : [])
    .map(normalizeClip)
    .filter((c) => c.endSec - c.startSec > MIN_PIECE_SEC)
    .sort((a, b) => a.startSec - b.startSec);
  const index = num(raw && raw.index, i);
  return {
    index,
    label: letter + (index + 1),
    name: String((raw && raw.name) || ""),
    muted: !!(raw && raw.muted),
    clips,
  };
}

/** Clean up what the host returned so the rest of this module can trust it. */
function normalizeLayout(raw) {
  const r = raw || {};
  const audioTracks = (Array.isArray(r.audioTracks) ? r.audioTracks : []).map((t, i) => normalizeTrack(t, i, "A"));
  const videoTracks = (Array.isArray(r.videoTracks) ? r.videoTracks : []).map((t, i) => normalizeTrack(t, i, "V"));
  let durationSec = num(r.durationSec);
  audioTracks.concat(videoTracks).forEach((t) =>
    t.clips.forEach((c) => {
      if (c.endSec > durationSec) durationSec = c.endSec;
    })
  );
  return {
    id: String(r.id || ""),
    name: String(r.name || ""),
    durationSec,
    audioTracks,
    videoTracks,
  };
}

/** Why a clip cannot be read straight from its file, or "" when it can. */
function clipProblem(clip) {
  if (clip.disabled) return "disabled";
  if (clip.isSequence) return "a nested sequence";
  if (!clip.mediaPath) return "has no media file (nested, generated or offline)";
  if (Math.abs(clip.speed - 1) > 0.001) return "has a speed change";
  return "";
}

function usableClips(track) {
  return track ? track.clips.filter((c) => !clipProblem(c)) : [];
}

/** Total timeline seconds covered by a set of clips (overlaps counted once). */
function coveredSeconds(clips) {
  let total = 0;
  let end = -Infinity;
  clips
    .slice()
    .sort((a, b) => a.startSec - b.startSec)
    .forEach((c) => {
      if (c.endSec <= end) return;
      total += c.endSec - Math.max(c.startSec, end);
      end = c.endSec;
    });
  return total;
}

function trackSummary(track) {
  const usable = usableClips(track);
  const files = [];
  usable.forEach((c) => {
    const b = baseName(c.mediaPath);
    if (files.indexOf(b) === -1) files.push(b);
  });
  return {
    index: track.index,
    label: track.label,
    name: track.name,
    muted: track.muted,
    clipCount: track.clips.length,
    usableCount: usable.length,
    coveredSec: coveredSeconds(usable),
    files,
  };
}

/** One line per audio track for the picker. */
function audioTrackSummaries(layout) {
  return layout.audioTracks.map(trackSummary);
}

function bestTrackIndex(tracks) {
  let best = -1;
  let bestCovered = 0;
  tracks.forEach((t) => {
    const covered = coveredSeconds(usableClips(t));
    if (covered > bestCovered + EPS) {
      best = t.index;
      bestCovered = covered;
    }
  });
  return best;
}

/** The audio track to preselect: the one covering most of the timeline (lowest wins ties). */
function defaultAudioTrack(layout) {
  return bestTrackIndex(layout.audioTracks);
}

/** The video track reels are cut from: the one covering most of the timeline. */
function pictureTrackIndex(layout) {
  return bestTrackIndex(layout.videoTracks);
}

function trackByIndex(tracks, index) {
  for (let i = 0; i < tracks.length; i++) if (tracks[i].index === index) return tracks[i];
  return null;
}

function pictureClips(layout) {
  return usableClips(trackByIndex(layout.videoTracks, pictureTrackIndex(layout)));
}

/** Media path of the longest picture clip: used for probing fps/size and as the "home" folder. */
function primaryPicturePath(layout) {
  let best = null;
  pictureClips(layout).forEach((c) => {
    if (!best || c.endSec - c.startSec > best.endSec - best.startSec) best = c;
  });
  return best ? best.mediaPath : "";
}

function overlapSec(a, b) {
  return Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
}

/**
 * Which channel of its file a track's clip carries.
 *
 * Premiere lays a multi-channel clip out as one mono item per channel, on
 * consecutive tracks, in channel order: channel 1 on the first of those
 * tracks, channel 2 on the next. So when the same piece of the same file sits
 * on several audio tracks at the same time, the clip's position among those
 * tracks is its channel number. A clip that is alone (a stereo clip on one
 * track, or a separate recorder file) returns null: use all of its channels.
 *
 * Premiere's scripting API does not expose the real channel mapping, so this is
 * an inference. The panel shows the result so the editor can see it.
 */
function channelRank(layout, trackIndex, clip) {
  const key = normPath(clip.mediaPath);
  const length = clip.endSec - clip.startSec;
  const sharing = [];
  layout.audioTracks.forEach((t) => {
    const twin = t.clips.some(
      (c) =>
        normPath(c.mediaPath) === key &&
        Math.abs(c.inSec - clip.inSec) < 0.05 &&
        overlapSec(c, clip) > length * 0.5
    );
    if (twin) sharing.push(t.index);
  });
  if (sharing.length < 2) return null;
  sharing.sort((a, b) => a - b);
  const rank = sharing.indexOf(trackIndex);
  return rank < 0 ? null : rank;
}

/**
 * What to read from disk to reproduce one audio track, in sequence time.
 * Returns { items, skipped, durationSec, error }.
 *   items:   [{ mediaPath, inSec, durSec, delaySec, channelRank, name }]
 *   skipped: [{ name, reason }]  clips that cannot be read from a file
 */
function audioPlan(layout, trackIndex) {
  const track = trackByIndex(layout.audioTracks, trackIndex);
  if (!track) return { items: [], skipped: [], durationSec: 0, error: "That audio track does not exist in this sequence." };
  const items = [];
  const skipped = [];
  track.clips.forEach((clip) => {
    const problem = clipProblem(clip);
    if (problem) {
      skipped.push({ name: clip.name || baseName(clip.mediaPath) || "clip", reason: problem });
      return;
    }
    items.push({
      mediaPath: clip.mediaPath,
      name: clip.name || baseName(clip.mediaPath),
      inSec: clip.inSec,
      durSec: clip.endSec - clip.startSec,
      delaySec: clip.startSec,
      channelRank: channelRank(layout, trackIndex, clip),
    });
  });
  let error = "";
  if (!items.length) {
    error = track.clips.length
      ? `${track.label} has no clip that can be read from a media file (${skipped[0].name} ${skipped[0].reason}).`
      : `${track.label} is empty.`;
  } else if (items.length > MAX_AUDIO_CLIPS) {
    error = `${track.label} has ${items.length} clips. Pick the raw sequence (before it was cut up), or use a transcript file.`;
  }
  const durationSec = items.reduce((m, it) => Math.max(m, it.delaySec + it.durSec), 0);
  return { items, skipped, durationSec, error };
}

/** Human description of what a plan reads, for the panel. */
function describePlan(plan) {
  const seen = [];
  plan.items.forEach((it) => {
    const what =
      (it.channelRank == null ? "all channels of " : `channel ${it.channelRank + 1} of `) + baseName(it.mediaPath);
    if (seen.indexOf(what) === -1) seen.push(what);
  });
  const shown = seen.slice(0, 3).join(", ") + (seen.length > 3 ? ` and ${seen.length - 3} more` : "");
  return shown;
}

/**
 * Map reel spans (sequence time) onto the picture clips under them.
 *
 * Each span becomes one piece per picture clip it crosses. A stretch with no
 * picture under it is dropped and counted in lostSec. When the chosen audio
 * track's clip at that point is a different file from the picture (a separate
 * recorder synced on the timeline), the piece also says where in that file the
 * matching audio is, so the host can lay it under the picture.
 *
 * Returns { pieces, lostSec }; each piece:
 *   { role, seqStartSec, seqEndSec, sourcePath, srcStartSec, srcEndSec,
 *     audio: null | { sourcePath, startSec, endSec } }
 */
function mapSpans(spans, layout, { audioTrackIndex } = {}) {
  const picture = pictureClips(layout);
  const audioTrack = audioTrackIndex == null ? null : trackByIndex(layout.audioTracks, audioTrackIndex);
  const audioClips = usableClips(audioTrack);
  const pieces = [];
  let lostSec = 0;

  (spans || []).forEach((span) => {
    const a0 = num(span.startSec);
    const b0 = num(span.endSec);
    if (b0 - a0 <= 0) return;
    let covered = 0;
    picture.forEach((clip) => {
      const a = Math.max(a0, clip.startSec);
      const b = Math.min(b0, clip.endSec);
      if (b - a < MIN_PIECE_SEC) return;
      covered += b - a;
      const piece = {
        role: span.role || "BODY",
        seqStartSec: a,
        seqEndSec: b,
        sourcePath: clip.mediaPath,
        srcStartSec: clip.inSec + (a - clip.startSec),
        srcEndSec: clip.inSec + (b - clip.startSec),
        audio: null,
      };
      const under = audioClips.filter((c) => c.startSec <= a + EPS && c.endSec >= b - EPS)[0];
      if (under && normPath(under.mediaPath) !== normPath(clip.mediaPath)) {
        piece.audio = {
          sourcePath: under.mediaPath,
          startSec: under.inSec + (a - under.startSec),
          endSec: under.inSec + (b - under.startSec),
        };
      }
      pieces.push(piece);
    });
    lostSec += Math.max(0, b0 - a0 - covered);
  });
  return { pieces, lostSec };
}

/**
 * The stretches of sequence time a reel's captions are timed against.
 *
 * mapSpans() cuts a span wherever the picture changes file, because the host
 * has to place one clip per file. Captions do not care about files: two pieces
 * that touch on the timeline are one continuous stretch of speech. Keeping them
 * as two would put a word that straddles the join into both, and show it twice.
 * So touching pieces are joined here; the total length is unchanged.
 */
function captionSegments(pieces) {
  const out = [];
  (pieces || []).forEach((p) => {
    const last = out[out.length - 1];
    if (last && Math.abs(p.seqStartSec - last.endSec) < 0.001) last.endSec = p.seqEndSec;
    else out.push({ startSec: p.seqStartSec, endSec: p.seqEndSec, role: p.role });
  });
  return out;
}

/**
 * Cache key for a transcript of one audio track: changes when any clip on the
 * track is moved, trimmed, replaced, or its file changes on disk.
 * `statFn(path)` returns { size, mtimeMs } (or throws).
 */
function planFingerprint(plan, statFn) {
  const hash = crypto.createHash("sha1");
  plan.items.forEach((it) => {
    let stat = "?";
    try {
      const st = statFn(it.mediaPath);
      stat = st.size + ":" + Math.round(st.mtimeMs);
    } catch (e) {
      /* missing file: the "?" still changes the key if it appears later */
    }
    hash.update(
      [
        normPath(it.mediaPath),
        stat,
        it.inSec.toFixed(3),
        it.durSec.toFixed(3),
        it.delaySec.toFixed(3),
        it.channelRank == null ? "mix" : it.channelRank,
      ].join("|") + "\n"
    );
  });
  return hash.digest("hex").slice(0, 16);
}

/**
 * Cache key for a set of reels: the audio they were transcribed from AND the
 * picture they are cut from. Reels saved from an earlier run are only offered
 * again when both are unchanged.
 */
function layoutFingerprint(layout, audioTrackIndex, statFn) {
  const hash = crypto.createHash("sha1");
  hash.update(planFingerprint(audioPlan(layout, audioTrackIndex), statFn) + "\n");
  pictureClips(layout).forEach((c) => {
    let stat = "?";
    try {
      const st = statFn(c.mediaPath);
      stat = st.size + ":" + Math.round(st.mtimeMs);
    } catch (e) {
      /* missing file */
    }
    hash.update([normPath(c.mediaPath), stat, c.inSec.toFixed(3), c.startSec.toFixed(3), c.endSec.toFixed(3)].join("|") + "\n");
  });
  return hash.digest("hex").slice(0, 16);
}

const ms = (v) => Math.round(v * 1000) / 1000;

/**
 * Every clip on every track under a reel's spans, laid out on the reel's clock,
 * so the reel carries the whole edit: interview camera, B-roll, images, graphics,
 * music and voiceover, each on the same track number it had in the sequence.
 *
 * spans: the reel's pieces in SEQUENCE seconds, in playback order ({ startSec, endSec }).
 * Returns { video: [...], audio: [...], skipped: [...] }. Each placement is
 *   { track, clipIndex, name, mediaPath, atSec, srcInSec, srcOutSec }
 * where atSec is the reel time it starts at and srcIn/srcOut the clip's own media
 * time for that stretch. A clip only partly under a span is trimmed to the span.
 * Disabled clips, clips with a speed change (they would play at the wrong speed)
 * and clips on muted audio tracks are skipped and listed with the reason.
 */
function everyTrackPieces(spans, layout) {
  const out = { video: [], audio: [], skipped: [] };
  const seen = {};
  const skip = (kind, track, clip, reason) => {
    const key = kind + track.index + ":" + clip.clipIndex + ":" + reason;
    if (seen[key]) return;
    seen[key] = true;
    out.skipped.push({ kind, track: track.label, name: clip.name, reason });
  };
  let at = 0;
  (spans || []).forEach((span) => {
    const a = num(span.startSec);
    const b = num(span.endSec);
    if (b - a <= MIN_PIECE_SEC) return;
    [["video", layout.videoTracks], ["audio", layout.audioTracks]].forEach(([kind, tracks]) => {
      tracks.forEach((track) => {
        track.clips.forEach((clip) => {
          const s = Math.max(a, clip.startSec);
          const e = Math.min(b, clip.endSec);
          if (e - s <= MIN_PIECE_SEC) return;
          if (clip.disabled) return skip(kind, track, clip, "disabled");
          if (Math.abs(clip.speed - 1) > 0.001) return skip(kind, track, clip, "has a speed change");
          if (kind === "audio" && track.muted) return skip(kind, track, clip, "is on a muted track");
          if (clip.clipIndex < 0) return skip(kind, track, clip, "could not be located in the sequence");
          const srcIn = clip.inSec + (s - clip.startSec);
          out[kind].push({
            track: track.index,
            clipIndex: clip.clipIndex,
            name: clip.name,
            mediaPath: clip.mediaPath,
            atSec: ms(at + (s - a)),
            srcInSec: ms(srcIn),
            srcOutSec: ms(srcIn + (e - s)),
          });
        });
      });
    });
    at += b - a;
  });
  return out;
}

module.exports = {
  everyTrackPieces,
  normalizeLayout,
  audioTrackSummaries,
  defaultAudioTrack,
  pictureTrackIndex,
  pictureClips,
  primaryPicturePath,
  channelRank,
  audioPlan,
  describePlan,
  mapSpans,
  captionSegments,
  planFingerprint,
  layoutFingerprint,
  coveredSeconds,
  clipProblem,
  baseName,
  MAX_AUDIO_CLIPS,
};
