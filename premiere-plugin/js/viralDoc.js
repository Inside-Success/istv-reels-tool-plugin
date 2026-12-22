"use strict";

/**
 * Viral reels: the reel label and the question document.
 *
 *   VRL-<reel id>-<client>-<question>     e.g. VRL-07-Don Legun-Who checks on him
 *
 * The label names the sequence in Premiere (and so the exported file) and the SRT.
 * The document lists every label with the question it answers, so whoever styles a
 * reel later knows what has to be on screen. Pure functions, no Premiere.
 */

const MAX_LABEL = 60; // the host cuts sequence names at 60; also safe for Windows paths and Drive
const MAX_CLIENT = 22;
const DANGLING = /^(?:a|an|the|to|of|for|and|or|but|with|in|on|at|about|from|is|are|do|does|you|your|if|when|that|who|what|how)$/i;

function clean(s) {
  return String(s || "")
    .replace(/[\\/:*?"<>|\u201c\u201d\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.\-]+|[\s.,;!\-]+$/g, "");
}

/** Cut at a word, never inside one, and never on a word that leaves the phrase hanging. */
function clip(s, max) {
  const text = clean(s);
  if (text.length <= max) return text;
  const words = text.slice(0, max + 1).split(" ");
  words.pop();
  while (words.length > 1 && DANGLING.test(words[words.length - 1])) words.pop();
  return clean(words.join(" ") || text.slice(0, max));
}

function reelLabel(reel, index, client) {
  const id = String(index).padStart(2, "0");
  const head = `VRL-${id}-${clip(client, MAX_CLIENT) || "Client"}-`;
  const what = [reel.question_label, reel.question, reel.text_hook, reel.spoken_hook, reel.title].map(clean).find(Boolean) || "Reel";
  return head + clip(what, MAX_LABEL - head.length);
}

function clock(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const two = (n) => String(n).padStart(2, "0");
  const h = Math.floor(t / 3600);
  return (h ? h + ":" + two(Math.floor((t % 3600) / 60)) : Math.floor(t / 60)) + ":" + two(t % 60);
}

// ── the document (.docx: a stored zip of three small XML files) ───────────────

const CRC = (() => {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const parts = [];
  const dir = [];
  let at = 0;
  files.forEach(([name, text]) => {
    const n = Buffer.from(name, "utf8");
    const d = Buffer.from(text, "utf8");
    const h = Buffer.alloc(26); // everything after the signature, shared by both headers
    h.writeUInt16LE(20, 0);
    h.writeUInt16LE(0x0800, 2); // names are UTF-8
    h.writeUInt16LE(0x21, 8); // 1 Jan 1980
    h.writeUInt32LE(crc32(d), 10);
    h.writeUInt32LE(d.length, 14);
    h.writeUInt32LE(d.length, 18);
    h.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), h, n, d]);
    dir.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), h, tail, n]));
    parts.push(local);
    at += local.length;
  });
  const central = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat(parts.concat(central, end));
}

function xml(s) {
  return String(s == null ? "" : s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function para(text, { bold = false, size = 20, after = 80 } = {}) {
  return `<w:p><w:pPr><w:spacing w:after="${after}"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>` +
    `${bold ? "<w:b/>" : ""}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
}

const COLUMNS = [["Reel", 3300], ["Question asked", 3700], ["On-screen line", 2700], ["Length", 900], ["In the recording", 1300], ["Check before posting", 2500]];

function table(rows) {
  const line = (cells, head) =>
    `<w:tr><w:trPr><w:cantSplit/>${head ? "<w:tblHeader/>" : ""}</w:trPr>` +
    cells.map((c, i) => `<w:tc><w:tcPr><w:tcW w:w="${COLUMNS[i][1]}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="E8E8E8"/>' : ""}</w:tcPr>${para(c, { bold: head || i === 0, after: 40 })}</w:tc>`).join("") +
    "</w:tr>";
  const edges = ["top", "left", "bottom", "right", "insideH", "insideV"].map((e) => `<w:${e} w:val="single" w:sz="4" w:space="0" w:color="BBBBBB"/>`).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="14400" w:type="dxa"/><w:tblBorders>${edges}</w:tblBorders><w:tblLayout w:type="fixed"/>` +
    '<w:tblCellMar><w:left w:w="90" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr>' +
    `<w:tblGrid>${COLUMNS.map((c) => `<w:gridCol w:w="${c[1]}"/>`).join("")}</w:tblGrid>` +
    line(COLUMNS.map((c) => c[0]), true) + rows.map((r) => line(r, false)).join("") + "</w:tbl>";
}

/** reels: [{ label, question, textHook, durationSec, startSec, notes: [] }]; unused: questions with no reel. */
function questionDoc({ client, reels, unused = [] }) {
  const body =
    para(`${clean(client) || "Client"}: Viral Reels and the questions they answer`, { bold: true, size: 32, after: 120 }) +
    para("The questions are the interviewer's own words from the recording. The reel name matches the sequence in Premiere and the exported file.", { after: 200 }) +
    table(reels.map((r) => [
      r.label, r.question || "Not detected", r.textHook || "", clock(r.durationSec), clock(r.startSec), (r.notes || []).join(" "),
    ])) +
    (unused.length ? para("", { after: 80 }) + para("Questions with no reel, and why", { bold: true, size: 24 }) + unused.map((q) => para(q)).join("") : "");
  return zip([
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>`],
  ]);
}

module.exports = { reelLabel, questionDoc, clip, clock, MAX_LABEL };
