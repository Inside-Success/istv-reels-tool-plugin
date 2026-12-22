/*
 * ISTV Reel Tool — ExtendScript host layer for Premiere Pro.
 *
 * This is the half of the plugin that talks to Premiere's scripting DOM. The
 * HTML panel (js/main.js) does the AI work (audio export → backend transcribe →
 * Claude reel selection → caption timing) and then hands each reel here to be
 * BUILT INSIDE PREMIERE:
 *
 *   ISTV.getActiveSource()   → tells the panel which media file to transcribe
 *                              (single-clip fallback; the panel now prefers the
 *                              two calls below)
 *   ISTV.listSequences()     → every sequence in the project, for the picker
 *   ISTV.getSequenceLayout() → one sequence's clips per audio/video track, so the
 *                              panel can transcribe a chosen audio track and map
 *                              reel times back to the files under them
 *   ISTV.buildReels(json)    → for each reel, create a 9:16 sequence, place the
 *                              cut-sheet spans, apply the vertical reframe, and
 *                              lay down karaoke captions (see captions.jsx).
 *
 * Everything is non-destructive: reels are new sequences referencing the master
 * clip. Premiere (Media Encoder) renders them — there is no FFmpeg render step.
 *
 * NOTE ON PORTABILITY: Premiere's ExtendScript API has drifted across versions
 * (sequence creation, Motion property indices, MOGRT import). The code below is
 * written defensively with fallbacks and is documented where a given Premiere
 * build may need a tweak. See premiere-plugin/README.md → "Verify in Premiere".
 */

// NOTE: json2.js (JSON polyfill) and captions.jsx (ISTV_Captions) are loaded
// explicitly by the panel (js/main.js → loadHost) via $.evalFile with absolute
// paths BEFORE any ISTV function runs. We intentionally do NOT use //@include
// here because the ExtendScript preprocessor include directive is not reliably
// honored when CEP loads a ScriptPath, which previously left JSON undefined and
// made every ISTV call throw.

// Implicit global (no `var`) so it persists globally regardless of the scope
// $.evalFile runs in — matches json2.js's JSON and captions.jsx's ISTV_Captions.
ISTV = (function () {

  // ── low-level helpers ──────────────────────────────────────────────────────

  function log(msg) {
    $.writeln("[ISTV] " + msg);
  }

  function ok(data) {
    return JSON.stringify({ ok: true, data: data === undefined ? null : data });
  }
  function err(message, detail) {
    return JSON.stringify({ ok: false, error: String(message), detail: detail ? String(detail) : "" });
  }

  function timeAt(seconds) {
    var t = new Time();
    t.seconds = seconds;
    return t;
  }

  /** Find a QE-independent projectItem for a media path; import it if missing. */
  function findOrImportItem(mediaPath) {
    var existing = findItemByPath(app.project.rootItem, mediaPath);
    if (existing) return existing;
    var before = countItems(app.project.rootItem);
    app.project.importFiles([mediaPath], true, app.project.rootItem, false);
    // importFiles is synchronous for local files; re-scan for the new item.
    var found = findItemByPath(app.project.rootItem, mediaPath);
    if (!found && countItems(app.project.rootItem) > before) {
      found = lastImportedItem(app.project.rootItem);
    }
    return found;
  }

  function normPath(p) {
    return String(p || "").replace(/\\/g, "/").toLowerCase();
  }

  function findItemByPath(bin, mediaPath) {
    var target = normPath(mediaPath);
    for (var i = 0; i < bin.children.numItems; i++) {
      var item = bin.children[i];
      if (item.type === ProjectItemType.BIN) {
        var deep = findItemByPath(item, mediaPath);
        if (deep) return deep;
      } else {
        var mp = "";
        try {
          mp = item.getMediaPath();
        } catch (e) {
          mp = "";
        }
        if (mp && normPath(mp) === target) return item;
      }
    }
    return null;
  }

  function countItems(bin) {
    var n = 0;
    for (var i = 0; i < bin.children.numItems; i++) {
      var item = bin.children[i];
      n += item.type === ProjectItemType.BIN ? countItems(item) : 1;
    }
    return n;
  }

  function lastImportedItem(bin) {
    var last = null;
    for (var i = 0; i < bin.children.numItems; i++) {
      var item = bin.children[i];
      if (item.type === ProjectItemType.BIN) {
        var deep = lastImportedItem(item);
        if (deep) last = deep;
      } else {
        last = item;
      }
    }
    return last;
  }

  // ── public: describe the media to transcribe ────────────────────────────────

  /**
   * The interview to transcribe is the master footage the editor has on their
   * timeline. Prefer a clip the editor explicitly selected; otherwise use the
   * longest video clip in the active sequence. Picking the first clip used to
   * select short silent intros/B-roll in edited timelines, producing a valid but
   * speechless one-minute upload and then a misleading "Missing transcript.words"
   * error at reel selection.
   */
  function getActiveSource() {
    try {
      var seq = app.project.activeSequence;
      if (!seq) {
        return err("No active sequence. Open your interview in a sequence (or drag the clip to a new sequence), then try again.");
      }
      var clip = selectedMediaClip(seq) || longestVideoClip(seq);
      if (!clip) {
        return err("The active sequence has no video clip. Add your interview footage to the timeline first.");
      }
      var item = clip.projectItem;
      var mediaPath = "";
      try {
        mediaPath = item.getMediaPath();
      } catch (e) {
        mediaPath = "";
      }
      if (!mediaPath) return err("Could not resolve the source file path for the clip on V1.");
      return ok({
        name: item.name,
        path: mediaPath,
        sequenceName: seq.name,
      });
    } catch (e) {
      return err("getActiveSource failed", e.toString());
    }
  }

  function clipDurationSeconds(clip) {
    try {
      return clip && clip.duration ? Number(clip.duration.seconds) || 0 : 0;
    } catch (e) {
      return 0;
    }
  }

  /** A selected timeline item with real source media is an explicit user choice. */
  function selectedMediaClip(seq) {
    try {
      if (typeof seq.getSelection !== "function") return null;
      var selected = seq.getSelection();
      var best = null;
      var bestDuration = -1;
      for (var i = 0; i < selected.length; i++) {
        var candidate = selected[i];
        if (!candidate || !candidate.projectItem) continue;
        // Avoid choosing a separately recorded audio item when the user has a
        // mixed selection. Older Premiere versions may omit mediaType, so only
        // reject it when the property explicitly says Audio.
        var mediaType = "";
        try {
          mediaType = String(candidate.mediaType || "").toLowerCase();
        } catch (e) {
          mediaType = "";
        }
        if (mediaType === "audio") continue;
        var mediaPath = "";
        try {
          mediaPath = candidate.projectItem.getMediaPath();
        } catch (e) {
          mediaPath = "";
        }
        if (!mediaPath) continue;
        var duration = clipDurationSeconds(candidate);
        if (!best || duration > bestDuration) {
          best = candidate;
          bestDuration = duration;
        }
      }
      return best;
    } catch (e) {
      return null;
    }
  }

  /** Best automatic guess: the interview is normally the longest V-track item. */
  function longestVideoClip(seq) {
    var best = null;
    var bestDuration = -1;
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
      var track = seq.videoTracks[t];
      for (var i = 0; i < track.clips.numItems; i++) {
        var candidate = track.clips[i];
        var duration = clipDurationSeconds(candidate);
        if (!best || duration > bestDuration) {
          best = candidate;
          bestDuration = duration;
        }
      }
    }
    return best;
  }

  // ── public: sequences and their track layout ────────────────────────────────

  var TICKS_PER_SECOND = 254016000000;

  function secondsOf(t) {
    try {
      if (t && t.seconds !== undefined) return Number(t.seconds) || 0;
    } catch (e) {}
    return 0;
  }

  function sequenceDurationSeconds(seq) {
    try {
      var ticks = Number(seq.end); // Sequence.end is a tick count, as a string
      if (ticks > 0) return ticks / TICKS_PER_SECOND;
    } catch (e) {}
    return 0;
  }

  function findSequenceById(id) {
    var want = String(id || "");
    if (!want) return null;
    for (var i = 0; i < app.project.sequences.numSequences; i++) {
      var s = app.project.sequences[i];
      if (String(s.sequenceID) === want) return s;
    }
    return null;
  }

  /** Every sequence in the project, flagging the active one. */
  function listSequences() {
    try {
      if (!app.project) return err("No project is open.");
      var active = app.project.activeSequence;
      var activeId = active ? String(active.sequenceID) : "";
      var out = [];
      for (var i = 0; i < app.project.sequences.numSequences; i++) {
        var s = app.project.sequences[i];
        var id = String(s.sequenceID);
        out.push({
          id: id,
          name: String(s.name || ""),
          active: id === activeId,
          durationSec: sequenceDurationSeconds(s),
        });
      }
      return ok({ sequences: out, activeId: activeId });
    } catch (e) {
      return err("listSequences failed", e.toString());
    }
  }

  /** Everything the panel needs to know about one clip on a track. Each read is
   *  guarded on its own: a generated item (title, adjustment layer) has no
   *  projectItem, a nested sequence has no media path, and older builds lack
   *  getSpeed — none of those may abort the whole layout. */
  function describeClip(clip) {
    var item = null;
    var mediaPath = "";
    var isSeq = false;
    var speed = 1;
    var disabled = false;
    var name = "";
    try { item = clip.projectItem; } catch (e0) { item = null; }
    if (item) {
      try { mediaPath = item.getMediaPath() || ""; } catch (e1) { mediaPath = ""; }
      try { if (typeof item.isSequence === "function") isSeq = !!item.isSequence(); } catch (e2) {}
    }
    try { name = String(clip.name || (item && item.name) || ""); } catch (e3) {}
    try {
      if (typeof clip.getSpeed === "function") {
        speed = Math.abs(Number(clip.getSpeed())) || 1;
        if (speed > 20) speed = speed / 100; // reported as a percentage on some builds
      }
    } catch (e4) { speed = 1; }
    try { disabled = !!clip.disabled; } catch (e5) {}
    return {
      name: name,
      mediaPath: String(mediaPath),
      isSequence: isSeq,
      speed: speed,
      disabled: disabled,
      startSec: secondsOf(clip.start),
      endSec: secondsOf(clip.end),
      inSec: secondsOf(clip.inPoint),
      outSec: secondsOf(clip.outPoint)
    };
  }

  function describeTracks(tracks) {
    var out = [];
    for (var t = 0; t < tracks.numTracks; t++) {
      var track = tracks[t];
      var clips = [];
      for (var i = 0; i < track.clips.numItems; i++) {
        var described = describeClip(track.clips[i]);
        described.index = i; // where it sits in track.clips, so a build can reach this exact clip again
        clips.push(described);
      }
      var muted = false;
      var name = "";
      try { muted = !!track.isMuted(); } catch (e1) {}
      try { name = String(track.name || ""); } catch (e2) {}
      out.push({ index: t, name: name, muted: muted, clips: clips });
    }
    return out;
  }

  /**
   * One sequence's audio and video tracks with their clips.
   * payload (JSON string): { sequenceId } — omitted or unknown means the active sequence.
   * Read-only: nothing in the project is changed and the active sequence stays put.
   */
  function getSequenceLayout(payloadJson) {
    try {
      var p = payloadJson ? JSON.parse(payloadJson) : {};
      var seq = findSequenceById(p.sequenceId) || app.project.activeSequence;
      if (!seq) return err("No sequence is open. Open the sequence that holds your footage, then click Re-detect.");
      return ok({
        id: String(seq.sequenceID),
        name: String(seq.name || ""),
        durationSec: sequenceDurationSeconds(seq),
        audioTracks: describeTracks(seq.audioTracks),
        videoTracks: describeTracks(seq.videoTracks)
      });
    } catch (e) {
      return err("getSequenceLayout failed", e.toString());
    }
  }

  // ── public: build reels as 9:16 sequences ───────────────────────────────────

  /**
   * payload (JSON string):
   * {
   *   sourcePath: "C:/.../interview.mp4",
   *   canvas: { width:1080, height:1920 },
   *   presetPath: "" | "C:/.../ISTV_Vertical_1080x1920.sqpreset",
   *   captionMode: "karaoke" | "native" | "none",
   *   binName: "ISTV Reels",
   *   reels: [ {
   *     id, index, title,
   *     segments: [ { startSec, endSec, role,           // SOURCE seconds
   *                   sourcePath,                        // optional: this span's own
   *                                                      // file (multi-file sessions);
   *                                                      // defaults to payload.sourcePath
   *                   audio: { sourcePath, startSec, endSec } } ],  // optional: the
   *                                                      // chosen audio when it is a
   *                                                      // separate file from the picture
   *     reframe:  { cropX, cropY, zoom },
   *     captionBlocks: [ { start_time_seconds, end_time_seconds, text,
   *                        words:[{word, localTime, end}] } ],   // REEL seconds
   *     srtText: "1\n00:00:00,000 --> ...",   // pre-rendered from the JSON
   *                                            // caption master (js/captionDoc.js)
   *     xmlText: "<?xml version=...",         // pre-rendered FCP7 XML (js/premiereXml.js)
   *                                            // — the primary caption path, see captions.jsx
   *   } ]
   * }
   */
  function buildReels(payloadJson) {
    try {
      var payload = JSON.parse(payloadJson);
      if (!app.project) return err("No project is open.");
      var master = findOrImportItem(payload.sourcePath);
      if (!master) return err("Could not find or import the source file: " + payload.sourcePath);

      var bin = ensureBin(payload.binName || "ISTV Reels");
      var canvas = payload.canvas || { width: 1080, height: 1920 };
      var built = [];
      var warnings = [];

      for (var i = 0; i < payload.reels.length; i++) {
        var reel = payload.reels[i];
        // Isolate each reel: one reel's failure must not abort the whole batch.
        try {
          built.push(buildOneReel(master, reel, canvas, payload, bin, warnings));
        } catch (reelErr) {
          built.push({ title: reel.title, ok: false, error: reelErr.toString() });
        }
      }

      var out = { built: built, warnings: warnings };
      // Host-side diagnostic log (independent of the panel) so caption/build
      // results are always inspectable even if the panel didn't reload.
      try {
        var lf = new File(Folder.temp.fsName + "/istv-host-build.json");
        lf.encoding = "UTF-8";
        lf.open("w");
        lf.write(JSON.stringify(out));
        lf.close();
      } catch (logErr) {
        /* ignore */
      }
      return ok(out);
    } catch (e) {
      return err("buildReels failed", e.toString());
    }
  }

  function ensureBin(name) {
    var root = app.project.rootItem;
    for (var i = 0; i < root.children.numItems; i++) {
      var it = root.children[i];
      if (it.type === ProjectItemType.BIN && it.name === name) return it;
    }
    return root.createBin(name);
  }

  function reelSequenceName(reel) {
    if (reel.label) return sanitize(reel.label); // viral reels: VRL-07-Client-Question
    return "Reel " + padNum(reel.index || reel.id || 1) + " - " + sanitize(reel.title || "Reel");
  }

  // Premiere counts time in 254,016,000,000 ticks/second. Snap to the exact
  // NTSC/standard frame durations so a 23.976/29.97 source doesn't drift.
  function fpsToTicks(fps) {
    var PER_SEC = 254016000000;
    var std = [
      { fps: 23.976, ticks: 10594584000 }, // 24000/1001
      { fps: 24, ticks: 10584000000 },
      { fps: 25, ticks: 10160640000 },
      { fps: 29.97, ticks: 8475667200 },   // 30000/1001
      { fps: 30, ticks: 8467200000 },
      { fps: 50, ticks: 5080320000 },
      { fps: 59.94, ticks: 4237833600 },   // 60000/1001
      { fps: 60, ticks: 4233600000 },
    ];
    for (var i = 0; i < std.length; i++) {
      if (Math.abs(fps - std[i].fps) < 0.05) return std[i].ticks;
    }
    return Math.round(PER_SEC / fps);
  }

  /**
   * The true "main video" frame rate — read straight from the master clip the way
   * Premiere itself interprets it (getFootageInterpretation). This is authoritative
   * and varies per project/camera (23.976 / 25 / 29.97 / 30 / 50 / 60 …), so we
   * never assume a fixed rate. Falls back to the panel-probed fps, then to 0.
   */
  function sourceFrameRate(master, fallbackFps) {
    try {
      if (master && typeof master.getFootageInterpretation === "function") {
        var interp = master.getFootageInterpretation();
        if (interp && interp.frameRate && interp.frameRate > 0) return Number(interp.frameRate);
      }
    } catch (e) {}
    return fallbackFps && fallbackFps > 0 ? fallbackFps : 0;
  }

  /**
   * Force the reel sequence to exactly canvas (1080x1920) at the SOURCE frame
   * rate. The built-in "9x16 30 fps" preset would otherwise conform e.g. a
   * 23.976fps interview to 30fps and make playback judder ("frames to and fro").
   * Done on the empty sequence before any clips are placed. Fully defensive — a
   * build that can't read/write settings still works, just at the preset's rate.
   */
  function normalizeSequenceSettings(seq, canvas, fps, warnings) {
    try {
      var s = seq.getSettings();
      if (!s) return;
      if (canvas && canvas.width) s.videoFrameWidth = canvas.width;
      if (canvas && canvas.height) s.videoFrameHeight = canvas.height;
      if (fps && fps > 0) {
        var t = new Time();
        t.ticks = String(fpsToTicks(fps));
        s.videoFrameRate = t;
      }
      try { s.videoPixelAspectRatio = 1.0; } catch (ePar) {}
      seq.setSettings(s);
    } catch (e) {
      if (warnings) warnings.push("Could not match sequence to source frame rate: " + e.toString());
    }
  }

  function buildOneReel(master, reel, canvas, payload, bin, warnings) {
    var seqName = reelSequenceName(reel);
    var seq = createVerticalSequence(seqName, canvas, payload.presetPath, warnings);
    if (!seq) return { title: reel.title, ok: false, error: "sequence creation failed" };

    moveSequenceToBin(seq, bin);
    // Match raster + frame rate to the SOURCE clip before placing clips (no conform
    // judder). Prefer the rate Premiere reads from the master; fall back to the
    // panel-probed fps. Frame rate is never fixed — it follows the main video.
    var srcFps = sourceFrameRate(master, payload.fps);
    normalizeSequenceSettings(seq, canvas, srcFps, warnings);

    // Place each cut-sheet span end-to-end on V1/A1 (a "cut" = a new insertion).
    var playhead = 0; // reel-timeline seconds
    var vTrack = seq.videoTracks[0];
    var aTrack = seq.audioTracks[0];
    var placed = [];
    var separateAudio = 0;
    var itemsByPath = {};
    var everyTrack = null;
    var cameras = null;
    if (reel.multicam && payload.sourceSequenceId) {
      var camSeq = findSequenceById(payload.sourceSequenceId);
      if (!camSeq) return { title: reel.title, sequenceName: seqName, ok: false, error: "the source sequence was not found" };
      cameras = placeCameras(seq, camSeq, reel.multicam, warnings, seqName);
      if (cameras.error) return { title: reel.title, sequenceName: seqName, ok: false, error: cameras.error };
    }
    if (!cameras && reel.everyTrack && payload.sourceSequenceId) {
      var sourceSeq = findSequenceById(payload.sourceSequenceId);
      if (sourceSeq) everyTrack = placeEveryTrack(seq, sourceSeq, reel.everyTrack, warnings, seqName);
      else warnings.push(seqName + ": the source sequence was not found, so only the main picture was cut.");
    }
    if (everyTrack || cameras) {
      // The whole edit is already placed track by track; the reel runs for the spans' total length.
      for (var es = 0; es < reel.segments.length; es++) {
        var espan = reel.segments[es];
        var edur = Math.max(0, espan.endSec - espan.startSec);
        if (edur <= 0) continue;
        placed.push({ at: playhead, dur: edur, span: espan });
        playhead += edur;
      }
    }
    for (var s = 0; !everyTrack && !cameras && s < reel.segments.length; s++) {
      var span = reel.segments[s];
      var dur = Math.max(0, span.endSec - span.startSec);
      if (dur <= 0) continue;
      // A span may name its own file: a session recorded as several files is cut
      // from whichever file sits under that stretch of the timeline.
      var spanItem = master;
      if (span.sourcePath) {
        var key = normPath(span.sourcePath);
        if (!itemsByPath[key]) itemsByPath[key] = findOrImportItem(span.sourcePath);
        spanItem = itemsByPath[key];
        if (!spanItem) {
          warnings.push(seqName + ": could not find or import " + span.sourcePath + "; that part was left out.");
          continue;
        }
      }
      setItemInOut(spanItem, span.startSec, span.endSec);
      // insertClip appends at the given reel time on the track.
      try {
        vTrack.insertClip(spanItem, timeAt(playhead));
      } catch (e1) {
        // Some builds only expose overwriteClip; fall back to it.
        vTrack.overwriteClip(spanItem, timeAt(playhead));
      }
      if (span.audio && span.audio.sourcePath) {
        if (placeSeparateAudio(seq, span.audio, playhead, warnings, seqName)) separateAudio++;
      }
      placed.push({ at: playhead, dur: dur, span: span });
      playhead += dur;
    }
    if (separateAudio > 0) {
      warnings.push(
        seqName + ": the selected audio is a separate file and was placed on the last audio track; " +
        "the picture clip's own audio is still on the tracks above it. Mute the one you do not want."
      );
    }

    // Apply the 9:16 reframe to every placed video clip (uniform per reel). With
    // every track placed, each video track is reframed, except clips with no media
    // file (titles and graphics), which are already laid out for the frame.
    if (cameras) {
      // Each camera is framed on its own: a side angle rarely has the face in the middle.
      var frames = reel.multicam.reframe || [];
      applyReframeToTrack(seq.videoTracks[0], frames[0] || reel.reframe || {}, master, canvas, warnings, true);
      applyReframeToTrack(seq.videoTracks[1], frames[1] || reel.reframe || {}, master, canvas, warnings, true);
    } else if (everyTrack) {
      for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
        applyReframeToTrack(seq.videoTracks[vt], reel.reframe || {}, master, canvas, warnings, true);
      }
    } else {
      applyReframeToTrack(vTrack, reel.reframe || {}, master, canvas, warnings);
    }

    // Captions. Primary path is xmlText (FCP XML import — see captions.jsx);
    // it covers both "native" (one clip per cue) and "karaoke" (chunked pop)
    // styles, so gate on any caption payload being present, not just blocks
    // (a pure-line-level doc has no word-level captionBlocks but still has
    // cues to render via xmlText).
    var hasCaptionPayload = !!(reel.xmlText || reel.srtText || (reel.captionBlocks && reel.captionBlocks.length));
    var captionResult = { mode: payload.captionMode || "karaoke", count: 0 };
    if (payload.captionMode !== "none" && hasCaptionPayload) {
      captionResult = ISTV_Captions.apply(seq, reel.captionBlocks, {
        mode: payload.captionMode || "karaoke",
        canvas: canvas,
        mogrtPath: payload.mogrtPath || "",
        reelName: seqName,
        srtText: reel.srtText || "",
        xmlText: reel.xmlText || "",
        durationSec: playhead,
        bin: bin, // import the caption sequence alongside its reel, not at project root
      });
      if (captionResult.warning) warnings.push(seqName + ": " + captionResult.warning);
    }

    // Stamp reel metadata onto the sequence via a description marker so the
    // editor can see the AI's caption/hashtags/why-it-works without leaving PP.
    if (reel.metadata) addMetadataMarker(seq, reel.metadata);

    return {
      title: reel.title,
      sequenceName: seqName,
      ok: true,
      durationSec: Math.round(playhead * 100) / 100,
      segments: placed.length,
      separateAudio: separateAudio,
      everyTrack: everyTrack,
      cameras: cameras,
      captions: captionResult,
    };
  }

  /**
   * Cut the whole edit into the reel: every clip under the reel's spans, on the
   * same track number it had in the source sequence (B-roll on V2 stays on V2,
   * music on A2 stays on A2). The panel worked out the placements
   * (js/timeline.js everyTrackPieces); this only places them.
   *
   * Video goes first. Placing a video clip also lays its own linked sound, which
   * would land on audio tracks the edit may have used for music or nothing at
   * all, so the reel's audio tracks are then cleared and the source sequence's
   * audio tracks are laid exactly as they were.
   *
   * Returns { video, audio, missing } counts, or null when nothing could be placed
   * (the caller then falls back to cutting the main picture only).
   */
  function placeEveryTrack(seq, sourceSeq, pieces, warnings, seqName) {
    var counts = { video: 0, audio: 0, missing: 0 };
    var needV = maxTrack(pieces.video) + 1;
    var needA = maxTrack(pieces.audio) + 1;
    ensureTracks(seq, needV, needA, warnings, seqName);

    placeKind(seq.videoTracks, sourceSeq.videoTracks, pieces.video || [], "video");
    var videoPlaced = countClips(seq.videoTracks);
    unlinkAll(seq);
    clearTracks(seq.audioTracks, warnings, seqName);
    if (countClips(seq.videoTracks) < videoPlaced) {
      // Removing the linked sound took the picture with it on this build: put the
      // picture back and leave its sound, rather than lose the picture.
      counts.video = 0;
      placeKind(seq.videoTracks, sourceSeq.videoTracks, pieces.video || [], "video");
      warnings.push(seqName + ": B-roll clips' own sound could not be removed separately and may play under the edit's audio. Check the audio tracks.");
    }
    placeKind(seq.audioTracks, sourceSeq.audioTracks, pieces.audio || [], "audio");

    if (counts.missing) {
      warnings.push(seqName + ": " + counts.missing + " clip(s) could not be placed (not enough tracks in the reel, or the clip could not be read). Check the reel against the edit.");
    }
    warnings.push(seqName + ": every track was cut in (" + counts.video + " video, " + counts.audio + " audio clips). Colour, effects and transitions are not copied; re-apply them where needed.");
    return counts.video + counts.audio ? counts : null;

    function placeKind(reelTracks, sourceTracks, list, kind) {
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        try {
          if (p.track >= reelTracks.numTracks || p.track >= sourceTracks.numTracks) { counts.missing++; continue; }
          var srcTrack = sourceTracks[p.track];
          var clip = srcTrack.clips[p.clipIndex];
          var item = clip ? clip.projectItem : null;
          if (!item) { counts.missing++; continue; }
          setItemInOut(item, p.srcInSec, p.srcOutSec);
          reelTracks[p.track].overwriteClip(item, timeAt(p.atSec));
          counts[kind]++;
        } catch (e) {
          counts.missing++;
        }
      }
    }
  }

  /**
   * Two cameras and one voice: V1 the lower camera, V2 the other one while it is on
   * show, A1 the voice.
   *
   * Placing a clip on ONE track is not enough in Premiere: a camera clip dropped on an
   * audio track also lays its picture on the video track of the same number, over what
   * is there. That is how Cam B once vanished under Cam A. So every clip here is placed
   * with both tracks named, the voice goes first, its picture is cleared, and the
   * cameras' own sound lands on spare tracks that are emptied afterwards.
   *
   * Then the result is read back and compared with the plan. A reel that does not match
   * is reported as failed: it must never be called built with the wrong picture in it.
   */
  function placeCameras(seq, sourceSeq, plan, warnings, seqName) {
    ensureTracks(seq, 2, 4, [], seqName);
    if (seq.videoTracks.numTracks < 2) return { error: "a second video track could not be added for the second camera" };

    put(plan.voice, sourceSeq.audioTracks, 0, 0);
    unlinkAll(seq);
    clearTracks(seq.videoTracks, [], seqName);

    var spare = 0;
    for (var a = 0; a < seq.audioTracks.numTracks; a++) if (seq.audioTracks[a].clips.numItems) spare = a + 1;
    if (!spare) return { error: "the voice track could not be placed" };
    ensureTracks(seq, 2, spare + 1, [], seqName);
    if (seq.audioTracks.numTracks <= spare) return { error: "a spare audio track could not be added" };

    put(plan.base, sourceSeq.videoTracks, 0, spare);
    put(plan.upper, sourceSeq.videoTracks, 1, spare);
    unlinkAll(seq);
    var pictures = countClips(seq.videoTracks);
    emptyAudio(function (t) { return t >= spare; });
    if (countClips(seq.videoTracks) < pictures) {
      // This build removes the picture with its sound: put it back and mute the sound.
      clearTracks(seq.videoTracks, [], seqName);
      put(plan.base, sourceSeq.videoTracks, 0, spare);
      put(plan.upper, sourceSeq.videoTracks, 1, spare);
      for (var m = spare; m < seq.audioTracks.numTracks; m++) { try { seq.audioTracks[m].setMute(1); } catch (eM) {} }
      warnings.push(seqName + ": the cameras' own sound could not be removed, so it was muted on A" + (spare + 1) + " and below.");
    }
    // A voice recorded on one channel of a camera brings the other channel with it.
    if (plan.voiceChannel !== null && plan.voiceChannel !== undefined && spare > 1 && plan.voiceChannel < spare) {
      emptyAudio(function (t) { return t < spare && t !== plan.voiceChannel; });
    }

    var wrong = mismatch(seq.videoTracks[0], plan.base) || mismatch(seq.videoTracks[1], plan.upper);
    if (wrong) return { error: "the cameras were not placed as planned (" + wrong + "). Delete this sequence and build it again" };
    var voiceTrack = seq.audioTracks[plan.voiceChannel && plan.voiceChannel < spare ? plan.voiceChannel : 0];
    if (plan.voice.length && !voiceTrack.clips.numItems) return { error: "the voice is missing from the reel" };
    return { base: plan.base.length, upper: plan.upper.length, voice: plan.voice.length };

    function put(list, sourceTracks, v, a1) {
      for (var i = 0; i < list.length; i++) {
        try {
          var clip = sourceTracks[list[i].track].clips[list[i].clipIndex];
          var item = clip ? clip.projectItem : null;
          if (!item) continue; // mismatch() reports what is missing
          setItemInOut(item, list[i].srcInSec, list[i].srcOutSec);
          seq.overwriteClip(item, timeAt(list[i].atSec), v, a1);
        } catch (e) {
          log(seqName + ": " + e.toString());
        }
      }
    }
    function emptyAudio(which) {
      for (var t = 0; t < seq.audioTracks.numTracks; t++) {
        if (!which(t)) continue;
        var clips = seq.audioTracks[t].clips;
        for (var c = clips.numItems - 1; c >= 0; c--) { try { clips[c].remove(false, false); } catch (e) {} }
      }
    }
    function mismatch(track, list) {
      var clips = track.clips;
      if (clips.numItems !== list.length) return list.length + " clips planned on " + (track === seq.videoTracks[0] ? "V1" : "V2") + ", " + clips.numItems + " found";
      for (var i = 0; i < list.length; i++) {
        var found = false;
        for (var c = 0; c < clips.numItems && !found; c++) {
          var path = "";
          try { path = clips[c].projectItem.getMediaPath(); } catch (e) {}
          found = Math.abs(secondsOf(clips[c].start) - list[i].atSec) < 0.1 && normPath(path) === normPath(list[i].mediaPath);
        }
        if (!found) return "no " + list[i].name + " at " + list[i].atSec + "s";
      }
      return "";
    }
  }

  function maxTrack(list) {
    var m = -1;
    for (var i = 0; list && i < list.length; i++) if (list[i].track > m) m = list[i].track;
    return m;
  }

  /** Add video/audio tracks to the reel when the edit uses more than the preset has. */
  function ensureTracks(seq, needV, needA, warnings, seqName) {
    var addV = Math.max(0, needV - seq.videoTracks.numTracks);
    var addA = Math.max(0, needA - seq.audioTracks.numTracks);
    if (!addV && !addA) return;
    try {
      app.enableQE();
      var qs = qe.project.getActiveSequence();
      // QE addTracks(videoCount, videoAfterIndex, audioCount, audioType, audioAfterIndex).
      // audioType 1 = stereo.
      qs.addTracks(addV, seq.videoTracks.numTracks, addA, 1, seq.audioTracks.numTracks);
    } catch (e) {
      /* reported below */
    }
    if (seq.videoTracks.numTracks < needV || seq.audioTracks.numTracks < needA) {
      warnings.push(seqName + ": the edit uses " + needV + " video / " + needA + " audio tracks and the reel has fewer; clips on the extra tracks were left out.");
    }
  }

  function countClips(tracks) {
    var n = 0;
    for (var t = 0; t < tracks.numTracks; t++) n += tracks[t].clips.numItems;
    return n;
  }

  /** Unlink every clip in the reel so its sound can be removed without its picture. */
  function unlinkAll(seq) {
    try {
      var groups = [seq.videoTracks, seq.audioTracks];
      for (var g = 0; g < groups.length; g++) {
        for (var t = 0; t < groups[g].numTracks; t++) {
          var clips = groups[g][t].clips;
          for (var c = 0; c < clips.numItems; c++) clips[c].setSelected(true, false);
        }
      }
      if (typeof seq.unlinkSelection === "function") seq.unlinkSelection();
      for (var g2 = 0; g2 < groups.length; g2++) {
        for (var t2 = 0; t2 < groups[g2].numTracks; t2++) {
          var clips2 = groups[g2][t2].clips;
          for (var c2 = 0; c2 < clips2.numItems; c2++) clips2[c2].setSelected(false, false);
        }
      }
    } catch (e) {
      /* older builds: clearTracks still runs, and the picture is put back if it went too */
    }
  }

  /** Remove every clip from the reel's audio tracks (the linked sound video placement brought in). */
  function clearTracks(tracks, warnings, seqName) {
    var failed = 0;
    for (var t = 0; t < tracks.numTracks; t++) {
      var clips = tracks[t].clips;
      for (var c = clips.numItems - 1; c >= 0; c--) {
        try { clips[c].remove(false, false); } catch (e) { failed++; }
      }
    }
    if (failed) warnings.push(seqName + ": could not clear " + failed + " auto-placed sound clip(s); B-roll sound may play under the edit's audio. Check and delete it.");
  }

  /**
   * Lay the editor's chosen audio under a span when it comes from a different
   * file than the picture (a recorder synced on the source timeline). It goes on
   * the LAST audio track so it does not overwrite the picture clip's own audio,
   * which Premiere places from A1 down. With a single audio track there is no
   * free track, so it is left out and the editor is told.
   */
  function placeSeparateAudio(seq, audio, atSec, warnings, seqName) {
    try {
      var n = seq.audioTracks.numTracks;
      if (n < 2) {
        warnings.push(seqName + ": no free audio track for the selected audio file; add it by hand.");
        return false;
      }
      var item = findOrImportItem(audio.sourcePath);
      if (!item) {
        warnings.push(seqName + ": could not find or import the selected audio file " + audio.sourcePath);
        return false;
      }
      setItemInOut(item, audio.startSec, audio.endSec);
      seq.audioTracks[n - 1].overwriteClip(item, timeAt(atSec));
      return true;
    } catch (e) {
      warnings.push(seqName + ": could not place the selected audio file (" + e.toString() + ").");
      return false;
    }
  }

  /**
   * Create a vertical sequence. Preferred path: a bundled .sqpreset via QE
   * (exact 9:16 raster). Fallback: createNewSequence (inherits project defaults)
   * + a warning telling the editor to confirm the frame size / run Auto Reframe.
   */
  function createVerticalSequence(name, canvas, presetPath, warnings) {
    // Preferred, no-dialog path: QE newSequence with a real .sqpreset file gives
    // an exact 9:16 raster silently. The panel auto-detects Premiere's built-in
    // "Social Media Portrait 9x16" preset, so presetPath is normally set.
    if (presetPath) {
      try {
        app.enableQE();
        var beforeId = app.project.activeSequence ? app.project.activeSequence.sequenceID : "";
        qe.project.newSequence(name, presetPath);
        var made = app.project.activeSequence;
        // QE makes the new sequence active; accept it by name or by changed id.
        if (made && (made.name === name || made.sequenceID !== beforeId)) return made;
      } catch (e) {
        warnings.push('"' + name + '": preset sequence creation failed (' + e.toString() + ").");
      }
    } else {
      warnings.push('"' + name + '": no 9:16 preset found; using project default raster.');
    }
    // Fallback WITHOUT the picker: createNewSequence's 2nd arg is a preset path;
    // passing one avoids the New Sequence dialog. With none, an empty string lets
    // older builds create silently (newer ones may prompt once).
    try {
      var seq = app.project.createNewSequence(name, presetPath || "");
      return app.project.activeSequence || seq;
    } catch (e2) {
      warnings.push("createNewSequence failed: " + e2.toString());
      return null;
    }
  }

  function moveSequenceToBin(seq, bin) {
    try {
      // The sequence has a backing projectItem; move it under our bin.
      var pi = seq.projectItem || sequenceProjectItem(seq);
      if (pi && bin) pi.moveBin(bin);
    } catch (e) {
      /* non-fatal — sequence just stays at the project root */
    }
  }

  function sequenceProjectItem(seq) {
    var root = app.project.rootItem;
    return findSequenceItem(root, seq.name);
  }
  function findSequenceItem(bin, name) {
    for (var i = 0; i < bin.children.numItems; i++) {
      var it = bin.children[i];
      if (it.type === ProjectItemType.BIN) {
        var d = findSequenceItem(it, name);
        if (d) return d;
      } else if (it.name === name) {
        return it;
      }
    }
    return null;
  }

  function setItemInOut(item, startSec, endSec) {
    try {
      item.setInPoint(timeAt(startSec), 4); // 4 = both video+audio media types
      item.setOutPoint(timeAt(endSec), 4);
    } catch (e) {
      // Older signature: separate media-type calls.
      try {
        item.setInPoint(timeAt(startSec), 1);
        item.setOutPoint(timeAt(endSec), 1);
        item.setInPoint(timeAt(startSec), 2);
        item.setOutPoint(timeAt(endSec), 2);
      } catch (e2) {
        /* leave full clip */
      }
    }
  }

  // ── reframe (Motion scale/position to fill 9:16) ─────────────────────────────

  /**
   * Scale/position the source so it fills the vertical frame. We fill by HEIGHT
   * (typical for a horizontal interview → vertical reel), then use cropX/cropY to
   * choose which slice of the wide frame is visible (0..1 → left..right / top..
   * bottom). zoom multiplies the fill scale. This mirrors the FFmpeg engine's
   * cover+crop semantics so reels frame the same as the old pipeline.
   */
  function applyReframeToTrack(vTrack, reframe, master, canvas, warnings, mediaOnly) {
    var srcW = 0, srcH = 0;
    try {
      var vi = master.getFootageInterpretation ? null : null;
    } catch (e) {}
    // We can't always read source raster from ExtendScript reliably; assume a
    // 16:9 source unless the panel provided real dimensions in reframe.src*.
    srcW = reframe.srcW || 1920;
    srcH = reframe.srcH || 1080;

    // Fill by height: match the source height to the canvas height. Premiere's
    // Scale is a percentage of the clip's native size as fit to the frame.
    var scalePct = (canvas.height / srcH) * 100;
    // If filling height leaves width narrower than the canvas, fill width instead.
    var scaledW = srcW * (scalePct / 100);
    if (scaledW < canvas.width) scalePct = (canvas.width / srcW) * 100;
    scalePct = scalePct * (reframe.zoom || 1);

    for (var c = 0; c < vTrack.clips.numItems; c++) {
      var clip = vTrack.clips[c];
      if (mediaOnly) {
        // Titles and graphics have no media file and are already laid out for the frame.
        var hasMedia = false;
        try { hasMedia = !!(clip.projectItem && clip.projectItem.getMediaPath && clip.projectItem.getMediaPath()); } catch (eM) {}
        if (!hasMedia) continue;
      }
      var motion = findComponent(clip, "Motion");
      if (!motion) continue;
      setProp(motion, ["Scale"], scalePct);
      // Position is normalized in Premiere (0.5,0.5 = centered). Shift horizontally
      // by (cropX-0.5) worth of the overshoot so the chosen slice is centered.
      var overshootX = Math.max(0, (srcW * (scalePct / 100)) - canvas.width) / canvas.width;
      var overshootY = Math.max(0, (srcH * (scalePct / 100)) - canvas.height) / canvas.height;
      var posX = 0.5 + (0.5 - (reframe.cropX != null ? reframe.cropX : 0.5)) * overshootX;
      var posY = 0.5 + (0.5 - (reframe.cropY != null ? reframe.cropY : 0.5)) * overshootY;
      setPositionProp(motion, posX, posY, warnings);
    }
  }

  function findComponent(clip, displayName) {
    try {
      for (var i = 0; i < clip.components.numItems; i++) {
        if (clip.components[i].displayName === displayName) return clip.components[i];
      }
    } catch (e) {}
    return null;
  }

  function setProp(component, names, value) {
    try {
      for (var i = 0; i < component.properties.numItems; i++) {
        var p = component.properties[i];
        for (var n = 0; n < names.length; n++) {
          if (p.displayName === names[n]) {
            p.setValue(value, true);
            return true;
          }
        }
      }
    } catch (e) {}
    return false;
  }

  function setPositionProp(motion, x, y, warnings) {
    // Position is a 2-value property; setValue expects an array [x,y] on most
    // builds. Some builds want separate Horizontal/Vertical props.
    var done = false;
    try {
      for (var i = 0; i < motion.properties.numItems; i++) {
        if (motion.properties[i].displayName === "Position") {
          motion.properties[i].setValue([x, y], true);
          done = true;
          break;
        }
      }
    } catch (e) {}
    if (!done && warnings) warnings.push("Could not set Position; reframe applied scale only.");
  }

  // ── metadata marker ─────────────────────────────────────────────────────────

  function addMetadataMarker(seq, meta) {
    try {
      var markers = seq.markers;
      var m = markers.createMarker(0);
      m.name = "ISTV: " + (meta.title || "Reel");
      var lines = [];
      if (meta.spokenHook) lines.push("HOOK: " + meta.spokenHook);
      if (meta.caption) lines.push("CAPTION: " + meta.caption);
      if (meta.hashtags && meta.hashtags.length) lines.push("TAGS: " + meta.hashtags.join(" "));
      if (meta.whyItWorks) lines.push("WHY: " + meta.whyItWorks);
      m.comments = lines.join("\n");
    } catch (e) {
      /* markers are a nicety; ignore failures */
    }
  }

  // ── misc ─────────────────────────────────────────────────────────────────────

  function padNum(n) {
    n = parseInt(n, 10) || 0;
    return n < 10 ? "0" + n : String(n);
  }
  function sanitize(s) {
    return String(s || "").replace(/[\\\/:*?"<>|]/g, "").substring(0, 60);
  }
  function newGuid() {
    // Premiere accepts an empty string for an auto-generated ID on most builds,
    // but a stable pseudo-GUID avoids collisions on the ones that don't.
    var s = "";
    var hex = "0123456789abcdef";
    for (var i = 0; i < 32; i++) s += hex.charAt(Math.floor(Math.random() * 16));
    return s;
  }

  /** Attach a low-res proxy to the source master so 4K plays back smoothly.
   *  Exports still use the full-res original. payload: { sourcePath, proxyPath }. */
  function attachProxy(payloadJson) {
    try {
      var p = JSON.parse(payloadJson);
      var master = findOrImportItem(p.sourcePath);
      if (!master) return err("Source clip not found in project: " + p.sourcePath);
      if (typeof master.attachProxy !== "function") {
        return err("This Premiere build cannot attach proxies from script — set it via File ▸ ... instead.");
      }
      var attached = master.attachProxy(String(p.proxyPath), 0); // 0 = attach as PROXY (not hi-res)
      // Best-effort: turn proxy playback on so it's smooth without a manual toggle.
      var enabled = false;
      try { app.enableProxies = true; enabled = true; } catch (e1) {}
      try { if (!enabled && app.project && app.project.setEnableProxies) { app.project.setEnableProxies(1); enabled = true; } } catch (e2) {}
      return ok({ attached: !!attached, autoEnabled: enabled, proxyPath: p.proxyPath });
    } catch (e) {
      return err("attachProxy failed", e.toString());
    }
  }

  function ping() {
    return ok({ app: app.appName || "PPRO", version: app.version, hasProject: !!app.project });
  }

  /** Best-effort pull-back of an existing caption track (§7c) — delegates
   *  entirely to the one caption bridge module (jsx/captions.jsx); see its
   *  pullCaptionTrack for why this is expected to report "unsupported" on
   *  most Premiere/CEP builds rather than silently doing nothing. */
  function pullCaptions() {
    try {
      var seq = app.project.activeSequence;
      if (!seq) return err("No active sequence.");
      return ok(ISTV_Captions.pullCaptionTrack(seq));
    } catch (e) {
      return err("pullCaptions failed", e.toString());
    }
  }

  /**
   * The exact frame rate buildOneReel will apply to the reel sequence —
   * Premiere's own footage interpretation, same as sourceFrameRate() below
   * uses internally, falling back to whatever the panel already probed via
   * ffprobe. Exposed so the panel can build the caption XML's frame numbers
   * against this SAME value (see js/main.js) instead of the raw ffprobe fps
   * alone — the two can genuinely differ for some footage, and a caption
   * sequence built at one fps nested inside a reel running at another drifts
   * out of sync over the length of the reel (reported as captions starting
   * in sync and slowly lagging later — a mismatched-frame-rate signature,
   * not a placement bug).
   */
  function getSourceFrameRate(payloadJson) {
    try {
      var p = JSON.parse(payloadJson);
      var master = findOrImportItem(p.sourcePath);
      if (!master) return err("Could not find or import the source file: " + p.sourcePath);
      return ok({ fps: sourceFrameRate(master, p.fallbackFps || 0) });
    } catch (e) {
      return err("getSourceFrameRate failed", e.toString());
    }
  }

  return {
    ping: ping,
    getActiveSource: getActiveSource,
    listSequences: listSequences,
    getSequenceLayout: getSequenceLayout,
    buildReels: buildReels,
    attachProxy: attachProxy,
    pullCaptions: pullCaptions,
    getSourceFrameRate: getSourceFrameRate,
  };
})();
