// Translyo translation engine (Cloudflare Workers compatible — no Node Buffer).
//
// How it keeps quality AND formatting:
// Word/PowerPoint split one sentence into many "runs" whenever the styling
// changes (a bold word, a link, a font change). Translating each run on its
// own breaks the sentence, especially for Chinese/Japanese/Korean where word
// order changes. So we translate whole PARAGRAPHS: the full paragraph text goes
// to the model, the translation is written into the paragraph's first text run
// and the other runs in that paragraph are emptied. Paragraph-level styling
// (headings, lists, tables, colours, fonts of the first run) is kept.
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";

const ARK_URL = "https://ark.cn-beijing.volces.com/api/v3/chat/completions";
const BATCH_CHARS = 3500; // characters of source text per model call
const CONCURRENCY = 4; // model calls in flight at once
const MAX_CALLS = 45; // stay under the Workers subrequest limit

async function callModel(segments, target, source, { apiKey, model }) {
  const sys =
    "You are a professional document translator. Translate each string in the JSON array " +
    `into ${target}. ` +
    (source && source !== "auto" ? `The source language is ${source}. ` : "") +
    "Rules: return ONLY a JSON array of strings, same length and order as the input. " +
    "Translate the full meaning naturally, as a native speaker would write it. " +
    "Keep numbers, units, product codes, URLs, e-mail addresses and line breaks unchanged. " +
    "No explanations. If a string has no translatable text, return it unchanged.";

  const r = await fetch(ARK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: JSON.stringify(segments) },
      ],
      temperature: 0.2,
    }),
  });
  if (!r.ok) throw new Error(`Translation engine error ${r.status}`);
  const data = await r.json();
  let content = (data?.choices?.[0]?.message?.content || "").trim();
  if (content.startsWith("```")) content = content.replace(/^```[a-z]*\n?/i, "").replace(/```$/, "").trim();
  let out;
  try {
    out = JSON.parse(content);
  } catch (e) {
    const m = content.match(/\[[\s\S]*\]/);
    try { out = m ? JSON.parse(m[0]) : null; } catch (e2) { out = null; }
  }
  if (!Array.isArray(out) || out.length !== segments.length) return null;
  return out.map((x) => (typeof x === "string" ? x : String(x)));
}

// Translate a batch; if the model returns a broken answer, split and retry.
async function translateBatch(segments, target, source, opts, budget) {
  if (budget.calls >= MAX_CALLS) return segments;
  budget.calls++;
  let res = null;
  try { res = await callModel(segments, target, source, opts); } catch (e) { budget.lastError = e; }
  if (res) return res;
  if (segments.length === 1) {
    if (budget.calls >= MAX_CALLS) return segments;
    budget.calls++;
    try { res = await callModel(segments, target, source, opts); } catch (e) { budget.lastError = e; }
    return res || segments;
  }
  const mid = Math.ceil(segments.length / 2);
  const a = await translateBatch(segments.slice(0, mid), target, source, opts, budget);
  const b = await translateBatch(segments.slice(mid), target, source, opts, budget);
  return a.concat(b);
}

async function translateAll(segments, target, source, opts) {
  const idx = [];
  segments.forEach((s, i) => { if (s && /[\p{L}]/u.test(s)) idx.push(i); });
  const result = segments.slice();
  if (!idx.length) return result;

  // Group into batches.
  const batches = [];
  let cur = [], size = 0;
  for (const i of idx) {
    const s = segments[i];
    if (size + s.length > BATCH_CHARS && cur.length) { batches.push(cur); cur = []; size = 0; }
    cur.push(i); size += s.length;
  }
  if (cur.length) batches.push(cur);

  const budget = { calls: 0, lastError: null };
  let next = 0, failed = 0;
  async function worker() {
    while (next < batches.length) {
      const b = batches[next++];
      const src = b.map((i) => segments[i]);
      const t = await translateBatch(src, target, source, opts, budget);
      t.forEach((v, k) => {
        result[b[k]] = v;
        if (v === src[k]) failed++;
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  // If almost nothing came back translated, tell the user instead of
  // returning their original file as if it were done.
  if (failed === idx.length) {
    throw new Error("The translation service is busy right now. Please try again in a minute.");
  }
  if (budget.calls >= MAX_CALLS && failed > 0) {
    throw new Error("This document is too long to translate in one go. Please split it into smaller files.");
  }
  return result;
}

export async function processTxt(buf, target, source, opts) {
  const text = strFromU8(buf);
  // Translate by paragraph (blank-line separated) so sentences stay whole.
  const parts = text.split(/(\r?\n\s*\r?\n)/);
  const segIdx = [], segs = [];
  parts.forEach((p, i) => { if (i % 2 === 0 && p.trim()) { segIdx.push(i); segs.push(p); } });
  const translated = await translateAll(segs, target, source, opts);
  segIdx.forEach((pi, k) => { parts[pi] = translated[k]; });
  return strToU8(parts.join(""));
}

// Which files inside each format hold visible text, and how paragraphs/text
// runs are tagged in them. Returns null for files we leave alone.
function shapeFor(ext, name) {
  if (ext === "docx" && /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/.test(name))
    return { para: "w:p", text: "w:t" };
  if (ext === "pptx" && /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/.test(name))
    return { para: "a:p", text: "a:t" };
  if (ext === "xlsx" && name === "xl/sharedStrings.xml") return { para: "si", text: "t" };
  if (ext === "xlsx" && /^xl\/worksheets\/sheet\d+\.xml$/.test(name)) return { para: "is", text: "t" };
  return null;
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function encodeEntities(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Walk the XML once and group text runs by the paragraph they belong to.
// Handles nested paragraphs (e.g. a text box inside a Word paragraph): each run
// belongs to the innermost open paragraph. Linear time, no heavy regex.
function collectRuns(xml, para, text) {
  const re = new RegExp(`<${para}(?=[\\s>/])[^>]*?(/?)>|</${para}>|(<${text}(?:\\s[^>]*)?>)([\\s\\S]*?)(</${text}>)|<${text}\\s*/>`, "g");
  const stack = [];
  let nextPara = 0;
  const runs = []; // { start, end, open, inner, close, para }
  let m;
  while ((m = re.exec(xml))) {
    const tok = m[0];
    if (m[2] !== undefined) {
      runs.push({ start: m.index, end: m.index + tok.length, open: m[2], inner: m[3], close: m[4], para: stack.length ? stack[stack.length - 1] : -1 });
    } else if (tok.startsWith(`</${para}`)) {
      stack.pop();
    } else if (tok.startsWith(`<${para}`) && !tok.startsWith(`<${text}`)) {
      if (m[1] !== "/") stack.push(nextPara++);
    }
  }
  return runs;
}

function groupByPara(runs) {
  const groups = new Map(); // para -> [runIndex]
  runs.forEach((r, i) => {
    const key = r.para === -1 ? "solo" + i : r.para;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  return [...groups.values()];
}

export async function processOfficeXml(buf, ext, target, source, opts) {
  const files = unzipSync(buf);
  const jobs = []; // { name, xml, runs, groups }
  const segs = [];
  for (const name of Object.keys(files)) {
    const shape = shapeFor(ext, name);
    if (!shape) continue;
    const xml = strFromU8(files[name]);
    const runs = collectRuns(xml, shape.para, shape.text);
    const groups = groupByPara(runs).filter((g) => g.map((i) => decodeEntities(runs[i].inner)).join("").trim());
    groups.forEach((g) => segs.push(g.map((i) => decodeEntities(runs[i].inner)).join("")));
    jobs.push({ name, xml, runs, groups });
  }
  if (!segs.length) return buf;

  const translated = await translateAll(segs, target, source, opts);

  let cursor = 0;
  for (const job of jobs) {
    if (!job.groups.length) continue;
    const replacement = new Map(); // runIndex -> new text
    for (const g of job.groups) {
      const t = translated[cursor++];
      g.forEach((ri, k) => replacement.set(ri, k === 0 ? t : ""));
    }
    let out = "", last = 0;
    job.runs.forEach((r, i) => {
      if (!replacement.has(i)) return;
      let open = r.open;
      if (ext === "docx" && !/xml:space=/.test(open)) open = open.replace(/>$/, ' xml:space="preserve">');
      out += job.xml.slice(last, r.start) + open + encodeEntities(replacement.get(i)) + r.close;
      last = r.end;
    });
    out += job.xml.slice(last);
    files[job.name] = strToU8(out);
  }
  return zipSync(files);
}

export const SUPPORTED = ["docx", "pptx", "xlsx", "txt"];

export async function translateDocument(buf, filename, target, source, opts) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (ext === "txt") return { buffer: await processTxt(buf, target, source, opts), ext };
  if (ext === "docx" || ext === "pptx" || ext === "xlsx")
    return { buffer: await processOfficeXml(buf, ext, target, source, opts), ext };
  if (ext === "doc" || ext === "ppt" || ext === "xls")
    throw new Error(`Old .${ext} files aren't supported. Open it in Word/PowerPoint/Excel and "Save as" .${ext}x, then upload again.`);
  if (ext === "pdf")
    throw new Error("PDF isn't supported yet. If you have the Word version, upload that instead.");
  throw new Error(`Unsupported file type .${ext}. Supported: Word (.docx), PowerPoint (.pptx), Excel (.xlsx), text (.txt).`);
}
