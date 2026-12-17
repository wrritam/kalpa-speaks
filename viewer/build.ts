import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, printError } from "../src/cli.js";
import type { ResultsFile } from "../src/results.js";
import { inspectWav } from "../src/wav.js";

export interface ViewerRun {
  run: number;
  audio: string;
  ttfaMs: number | null;
  totalMs: number | null;
  audioSeconds: number;
  status: string;
}
export interface ViewerSentence {
  id: string;
  category: string;
  text: string;
  runs: ViewerRun[];
}

const viewerRoot = dirname(fileURLToPath(import.meta.url));
const sentenceIds = Array.from({ length: 28 }, (_, index) => `d${String(index + 1).padStart(2, "0")}`);

export async function directoryBytes(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) bytes += await directoryBytes(path);
    else if (entry.isFile()) bytes += (await stat(path)).size;
  }
  return bytes;
}

/** Package the recorded dates study only; no API client or environment loading. */
export async function buildViewer(options: { resultsPath?: string; outputDir?: string } = {}) {
  const resultsPath = resolve(options.resultsPath ?? join(viewerRoot, "../out-dates/results.json"));
  const outputDir = resolve(options.outputDir ?? join(viewerRoot, "public"));
  const sourceRoot = dirname(resultsPath);
  const sourceAudioRoot = resolve(sourceRoot, "audio") + sep;
  const file = JSON.parse(await readFile(resultsPath, "utf8")) as ResultsFile;
  if (!Array.isArray(file.results) || file.results.length !== 84) {
    throw new Error("The dates viewer requires 84 results: d01–d28 with runs 1, 2, and 3 each.");
  }

  const sentences = new Map<string, ViewerSentence>();
  const copies: { source: string; target: string; audioSeconds: number }[] = [];
  const missing: string[] = [];
  const sources = new Set<string>();
  for (const row of file.results) {
    if (!sentenceIds.includes(row.id) || ![1, 2, 3].includes(row.run ?? 0) ||
        typeof row.category !== "string" || typeof row.text !== "string" || !row.ws) {
      throw new Error("Each result must have a date sentence ID, run 1–3, category, exact text, and WS measurements.");
    }
    const run = row.run!;
    let sentence = sentences.get(row.id);
    if (!sentence) { sentence = { id: row.id, category: row.category, text: row.text, runs: [] }; sentences.set(row.id, sentence); }
    if (sentence.category !== row.category || sentence.text !== row.text) throw new Error(`Category/text differs across runs of ${row.id}.`);
    if (sentence.runs.some((item) => item.run === run)) throw new Error(`Duplicate result for ${row.id} run ${run}.`);
    for (const timing of [row.ws.ttfaMs, row.ws.totalMs]) {
      if (timing !== null && (typeof timing !== "number" || !Number.isFinite(timing) || timing < 0)) throw new Error(`Invalid timing for ${row.id} run ${run}.`);
    }
    if (!Number.isFinite(row.ws.audioSeconds) || row.ws.audioSeconds < 0 ||
        !["completed", "failed", "cancelled"].includes(row.ws.status)) throw new Error(`Invalid status/duration for ${row.id} run ${run}.`);

    const audio = `audio/${row.id}-run-${run}.wav`;
    sentence.runs.push({ run, audio, ttfaMs: row.ws.ttfaMs, totalMs: row.ws.totalMs,
      audioSeconds: row.ws.audioSeconds, status: row.ws.status });
    if (!row.ws.audioFile) { missing.push(`${row.id} run ${run}: no audio file recorded`); continue; }
    const source = resolve(sourceRoot, row.ws.audioFile);
    if (!source.startsWith(sourceAudioRoot) || !source.endsWith(".wav")) throw new Error(`Invalid source audio path: ${row.ws.audioFile}`);
    if (sources.has(source)) throw new Error(`Multiple runs reference the same recording: ${row.ws.audioFile}`);
    sources.add(source);
    try {
      const info = await stat(source);
      if (!info.isFile()) { missing.push(`${row.id} run ${run}: ${row.ws.audioFile} (not a file)`); continue; }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      missing.push(`${row.id} run ${run}: ${row.ws.audioFile}`); continue;
    }
    copies.push({ source, target: audio, audioSeconds: row.ws.audioSeconds });
  }
  for (const id of sentenceIds) {
    if (sentences.get(id)?.runs.length !== 3) throw new Error(`Missing results for ${id}; expected exactly three runs.`);
  }
  if (missing.length) throw new Error(`Missing audio clips (${missing.length}):\n${missing.map((item) => `- ${item}`).join("\n")}`);
  const data = sentenceIds.map((id) => {
    const sentence = sentences.get(id)!;
    sentence.runs.sort((a, b) => a.run - b.run);
    return sentence;
  });

  // Stage and validate everything before replacing any previous generated viewer.
  await mkdir(dirname(outputDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outputDir), ".viewer-build-"));
  try {
    await mkdir(join(staging, "audio"));
    for (const clip of copies) {
      await copyFile(clip.source, join(staging, clip.target));
      const wav = inspectWav(await readFile(join(staging, clip.target)));
      if (Math.abs(wav.audioSeconds - clip.audioSeconds) > 1e-6) throw new Error(`Recorded duration disagrees with WAV: ${clip.target}`);
    }
    for (const name of ["index.html", "styles.css", "app.js"]) await copyFile(join(viewerRoot, "src", name), join(staging, name));
    await writeFile(join(staging, "data.json"), JSON.stringify(data, null, 2) + "\n");
    await rm(outputDir, { recursive: true, force: true });
    await rename(staging, outputDir);
  } finally { await rm(staging, { recursive: true, force: true }); }
  return { outputDir, sentences: data.length, clips: copies.length, missing, bytes: await directoryBytes(outputDir) };
}

if (isMain(import.meta.url)) {
  buildViewer().then((result) => {
    console.log(`Built ${result.outputDir}: ${result.sentences} sentences, ${result.clips} WAV clips.`);
    console.log("Missing clips: none. All WAV headers and durations validated.");
    console.log(`Total size: ${result.bytes.toLocaleString("en-IN")} bytes (${(result.bytes / 1_000_000).toFixed(2)} MB / ${(result.bytes / 1024 ** 2).toFixed(2)} MiB).`);
    if (result.bytes > 50_000_000) console.log("Over 50 MB: I can compress the audio to MP3 or Opus if requested.");
  }).catch(printError);
}
