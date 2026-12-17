import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isMain, printError } from "./cli.js";
import { latencyStats } from "./results.js";
import type { ResultsFile } from "./results.js";

const escape = (v: unknown) => String(v).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const ms = (v: number | null) => v === null ? "—" : `${Math.round(v)} ms`;

async function treeBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else if (entry.isFile() && !entry.name.endsWith(".html")) total += (await stat(path)).size;
  }
  return total;
}

export async function generateReport(input: string, output: string, inlineLimitBytes = 20 * 1024 * 1024): Promise<{ embedded: boolean }> {
  if (!output.toLowerCase().endsWith(".html") || resolve(input) === resolve(output)) throw new Error("Report output must be a separate .html file.");
  const file = JSON.parse(await readFile(input, "utf8")) as ResultsFile;
  if (!file?.metadata || !Array.isArray(file.results) || file.results.some((r) => !r.ws || typeof r.id !== "string")) {
    throw new Error("Expected {metadata, results} from npm run stress.");
  }
  const dataDir = dirname(resolve(input));
  const embed = await treeBytes(dataDir) <= inlineLimitBytes;
  if (!embed) console.warn("Report inputs exceed ~20 MiB. Using relative audio paths: keep the audio directory with the HTML report.");
  const audioRoot = resolve(dataDir, "audio") + sep;
  async function player(name: string | undefined, label: string) {
    if (!name) return '<span class="muted">No audio generated</span>';
    const path = resolve(dataDir, name);
    if (!path.startsWith(audioRoot) || !path.endsWith(".wav")) throw new Error(`Unsafe audio path: ${name}`);
    try {
      const bytes = await readFile(path);
      const src = embed ? `data:audio/wav;base64,${bytes.toString("base64")}`
        : relative(dirname(resolve(output)), path).split(sep).map(encodeURIComponent).join("/");
      return `<audio controls preload="none" aria-label="${escape(label)}" src="${escape(src)}"></audio>`;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      console.warn(`Missing audio: ${name}`);
      return '<span class="muted">Audio file unavailable</span>';
    }
  }
  const rows: string[] = [];
  for (const [index, row] of file.results.entries()) {
    const clipId = row.clipId ?? (row.run ? `${row.id}-run-${row.run}` : row.id);
    const audio = await player(row.ws.audioFile, `${clipId}, WebSocket audio`);
    rows.push(`<tr data-index="${index}"><td><span class="id">${escape(clipId)}</span><br><span class="muted">Sentence ${escape(row.id)} · Run ${row.run ?? 1}</span><br><span class="category">${escape(row.category)}</span></td>
      <td><p class="sentence">${escape(row.text)}</p><span class="badge ${row.ws.status === "completed" ? "ok" : "bad"}">${escape(row.ws.status)}</span>
      ${row.ws.error ? `<p class="error">${escape(row.ws.error.type)}: ${escape(row.ws.error.message)}</p>` : ""}
      ${row.ws.status !== "completed" && row.ws.audioFile ? '<p class="error">Partial audio; generation did not complete.</p>' : ""}
      <div>${audio}</div>${row.http ? `<details><summary>HTTP comparison · ${ms(row.http.totalMs)} · ${escape(row.http.status)}</summary>${await player(row.http.audioFile, `${clipId}, HTTP audio`)}${row.http.error ? `<p class="error">${escape(row.http.error.message)}</p>` : ""}</details>` : ""}</td>
      <td class="timing"><strong>${ms(row.ws.ttfaMs)}</strong> TTFA<br><span class="muted">Connect: ${ms(row.ws.connectMs)}<br>Total: ${ms(row.ws.totalMs)}<br>${row.ws.audioSeconds.toFixed(2)} s audio<br>${row.ws.attempts} attempt(s)</span></td>
      <td><fieldset ${row.ws.audioFile ? "" : "disabled"}><legend class="sr-only">Rate ${escape(clipId)}</legend>${["Good", "Partly wrong", "Wrong"].map((rating) => `<label class="rating"><input type="radio" name="rating-${index}" value="${rating}">${rating}</label>`).join("")}</fieldset>
      <button type="button" class="clear" data-clear="${index}">Clear rating</button><label class="notes-label" for="notes-${index}">What I actually hear</label><textarea id="notes-${index}" aria-label="Notes for ${escape(clipId)}" placeholder="Write what you actually hear." rows="3"></textarea></td></tr>`);
  }
  const clipCount = file.metadata.clipCount ?? file.metadata.sentenceCount;
  const stats = latencyStats(file.results);
  const json = JSON.stringify(file).replaceAll("<", "\\u003c");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kalpa · Hinglish listening report</title>
<style>
:root{color-scheme:light;--ink:#252137;--muted:#6e6b7a;--line:#dedbe4;--accent:#6540b8}*{box-sizing:border-box}body{margin:0;background:#f8f7fa;color:var(--ink);font:15px/1.55 system-ui,sans-serif}main{max-width:1400px;margin:auto;padding:42px 28px}h1{font-size:38px;letter-spacing:-1.5px;margin:8px 0}h2{font-size:20px}.eyebrow,.category{font-size:12px;text-transform:uppercase;letter-spacing:1px;color:var(--muted)}.lede{max-width:850px}.stats{display:flex;gap:50px;flex-wrap:wrap;margin:28px 0}.stat strong{display:block;font-size:30px;letter-spacing:-1px}.muted{color:var(--muted);font-size:13px}.toolbar{position:sticky;top:0;background:#f8f7faf5;border-block:1px solid var(--line);padding:14px 0;display:flex;gap:16px;align-items:center;z-index:1}button{font:inherit;cursor:pointer;border:0;border-radius:8px;padding:10px 16px;background:var(--accent);color:white}button.clear{background:transparent;color:var(--accent);font-size:12px;padding:4px 0}table{width:100%;border-collapse:collapse}th{text-align:left;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:1px}td,th{padding:22px 14px;border-bottom:1px solid var(--line);vertical-align:top}th:first-child,td:first-child{padding-left:0;min-width:130px}.id{font:13px ui-monospace,monospace}.sentence{margin-top:0;max-width:570px}.badge{font-size:11px;padding:3px 7px;border-radius:5px}.ok{background:#def0e7;color:#266746}.bad{background:#ffe1de;color:#a22b25}.error{font-size:12px;color:#9f312b}audio{width:100%;max-width:380px;margin-top:12px;height:36px}.timing{min-width:120px}fieldset{border:0;padding:0;display:flex;gap:8px;flex-wrap:wrap}.rating{font-size:12px;white-space:nowrap}input{accent-color:var(--accent)}textarea{display:block;resize:vertical;width:100%;min-width:210px;border:1px solid var(--line);border-radius:7px;padding:9px;font:13px system-ui;margin-top:6px;background:white}details{margin-top:12px;font-size:12px}summary{cursor:pointer}.table-scroll{overflow:auto}#category-summary{max-width:700px}#category-summary td,#category-summary th{padding:10px}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}a{color:var(--accent)}@media(max-width:600px){main{padding:24px 16px}h1{font-size:30px}.stats{gap:24px}.toolbar{flex-wrap:wrap}}
.sentence{white-space:pre-wrap}.notes-label{display:block;font-size:12px;color:var(--muted);margin-top:8px}.rating{border:1px solid var(--line);border-radius:6px;padding:5px 7px;cursor:pointer}.rating:has(input:checked){background:#eae2fa;border-color:var(--accent)}
</style></head><body><main>
<div class="eyebrow">Kalpa / Hinglish lab</div><h1>Listen closely.</h1><p class="lede">A human listening study of Hindi and English in the same sentence. Rate the WebSocket clips for pronunciation and meaning; use notes to capture specific failures. No automated pronunciation scores.</p>
<p class="muted">${escape(file.metadata.voice)} · ${escape(file.metadata.model)} · ${escape(file.metadata.date)}<br>Machine location: ${escape(file.metadata.regionNote)} · ${escape(file.metadata.nodeVersion)} · ${file.results.length} recorded of ${clipCount} planned clips · ${file.metadata.sentenceCount} sentences × ${file.metadata.repeat ?? 1} run(s)${file.metadata.interrupted ? " · interrupted run" : ""}</p>
<div class="stats"><div class="stat">Median TTFA<strong>${ms(stats.median)}</strong></div><div class="stat">p95 TTFA<strong>${ms(stats.p95)}</strong></div><div class="stat">Successful clips<strong>n = ${stats.n}</strong></div></div>
<p class="muted">TTFA: sending the flush → first responseAudio at the measurement machine, including network. Connection setup is excluded. p95 uses nearest rank over successful clips only. ${embed ? "Audio is embedded; this HTML file is portable." : "Audio uses relative paths; keep the audio directory with this report."}</p>
<div class="toolbar"><button id="download" type="button">Download my ratings (JSON)</button><strong id="rated" aria-live="polite"></strong><span id="storage-note" class="muted"></span></div>
<div class="table-scroll"><table><thead><tr><th>Clip & category</th><th>Exact text & audio</th><th>Timing per run</th><th>Your rating & notes</th></tr></thead><tbody>${rows.join("\n")}</tbody></table></div>
<h2>Pass rates by category</h2><p class="muted">Good / rated clips. Partly wrong and Wrong do not pass. Unrated clips are excluded.</p><table id="category-summary"><thead><tr><th>Category</th><th>Rated</th><th>Good</th><th>Pass rate</th></tr></thead><tbody></tbody></table><p id="unrated" class="muted"></p>
<script type="application/json" id="report-data">${json}</script><script>${ratingsScript}</script>
</main></body></html>`;
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(output, html);
  return { embedded: embed };
}

const ratingsScript = String.raw`
const data = JSON.parse(document.getElementById('report-data').textContent);
const clipCount = data.metadata.clipCount ?? data.metadata.sentenceCount;
const clipId = row => row.clipId || (row.run ? row.id + '-run-' + row.run : row.id);
const key = 'kalpa-ratings:' + data.metadata.date + ':' + data.metadata.voiceId;
let saved = {};
try { const value = JSON.parse(localStorage.getItem(key) || '{}'); if (value && typeof value === 'object') saved = value; } catch {}
const rows = [...document.querySelectorAll('tr[data-index]')];
rows.forEach((row, i) => {
  const value = saved[clipId(data.results[i])];
  if (value && ['Good', 'Partly wrong', 'Wrong'].includes(value.rating)) {
    [...row.querySelectorAll('input')].find(input => input.value === value.rating).checked = true;
  }
  if (value && typeof value.notes === 'string') row.querySelector('textarea').value = value.notes;
  row.querySelector('[data-clear]').onclick = () => { row.querySelectorAll('input').forEach(input => input.checked = false); update(); };
  row.addEventListener('input', update);
});
function ratings() {
  return rows.map((row, i) => ({id:data.results[i].id, run:data.results[i].run ?? 1,
    clipId:clipId(data.results[i]), category:data.results[i].category,
    text:data.results[i].text, rating:row.querySelector('input:checked')?.value || null,
    notes:row.querySelector('textarea').value}));
}
function update() {
  const values = ratings();
  const rated = values.filter(value => value.rating);
  document.getElementById('rated').textContent = 'Rated ' + rated.length + ' of ' + clipCount;
  const categories = new Map();
  values.forEach(value => {
    if (!categories.has(value.category)) categories.set(value.category, {rated:0, good:0});
    const counts = categories.get(value.category);
    if (value.rating) counts.rated++;
    if (value.rating === 'Good') counts.good++;
  });
  const body = document.querySelector('#category-summary tbody'); body.replaceChildren();
  categories.forEach((counts, category) => {
    const tr = document.createElement('tr');
    [category, counts.rated, counts.good, counts.rated ? (100 * counts.good / counts.rated).toFixed(1) + '%' : '—'].forEach(value => {
      const td = document.createElement('td'); td.textContent = value; tr.append(td);
    }); body.append(tr);
  });
  document.getElementById('unrated').textContent = 'Unrated: ' + (values.filter(value => !value.rating).map(value => value.clipId).join(', ') || 'none') +
    (data.results.length < clipCount ? ' · ' + (clipCount - data.results.length) + ' clips not generated' : '');
  try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(values.map(value => [value.clipId, value])))); }
  catch { document.getElementById('storage-note').textContent = 'Local storage unavailable; download ratings before closing.'; }
}
document.getElementById('download').onclick = () => {
  const blob = new Blob([JSON.stringify({metadata:data.metadata, ratedAt:new Date().toISOString(), ratings:ratings()}, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = 'kalpa-ratings.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
update();
`;

async function main() {
  const { values } = parseArgs({ options: { input: { type: "string", default: "out/results.json" },
    out: { type: "string" }, "no-open": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) { console.log("Usage: npm run report -- [--input out/results.json] [--out out/report.html] [--no-open]"); return; }
  const input = resolve(values.input);
  const output = resolve(values.out ?? resolve(dirname(input), "report.html"));
  await generateReport(input, output);
  const url = pathToFileURL(output).href;
  console.log(`Report: ${url}`);
  if (!values["no-open"]) {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
    const child = spawn(command, process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url], { detached: true, stdio: "ignore" });
    child.on("error", () => console.warn("Could not open a browser automatically; open the report URL above."));
    child.unref();
  }
}
if (isMain(import.meta.url)) main().catch(printError);
