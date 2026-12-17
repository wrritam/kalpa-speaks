import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_MODEL, DEFAULT_VOICE, KalpaApiError, KalpaClient } from "./client.js";
import type { StreamSummary } from "./client.js";
import { isMain, printError } from "./cli.js";
import { getApiKey } from "./env.js";
import { parseSentences } from "./results.js";
import type { HttpResult, ResultRow, ResultsFile } from "./results.js";
import { pcmToWav } from "./wav.js";

async function mustBeNew(path: string): Promise<void> {
  try { await access(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Output already exists: ${path}. Choose a new --out directory.`);
}

function failure(error: unknown) {
  let message = error instanceof Error ? error.message : "Generation failed.";
  const key = process.env.KALPA_API_KEY?.trim();
  if (key) message = message.replaceAll(key, "[redacted]");
  return { type: error instanceof KalpaApiError ? error.type : "client_error", message };
}

export async function runStress(args = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({ args, options: {
    voice: { type: "string", default: DEFAULT_VOICE }, http: { type: "boolean", default: false },
    region: { type: "string", default: "not provided" }, out: { type: "string", default: "out" },
    input: { type: "string", default: "test-sentences.json" }, limit: { type: "string" },
    repeat: { type: "string", default: "1" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log('Usage: npm run stress -- [--voice "Arjun (hindi)"] [--http] [--region "machine location"] [--out out] [--input test-sentences.json] [--repeat 1] [--limit 1]');
    return;
  }
  const repeat = Number(values.repeat);
  if (!/^\d+$/.test(values.repeat) || !Number.isSafeInteger(repeat) || repeat < 1) {
    throw new Error("--repeat must be a positive whole number.");
  }
  const fixture = await readFile(resolve(values.input), "utf8");
  let sentences = parseSentences(JSON.parse(fixture));
  if (values.limit !== undefined) {
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > sentences.length) throw new Error("--limit must be between 1 and the fixture length.");
    sentences = sentences.slice(0, limit);
  }
  const out = resolve(values.out);
  const clipCount = sentences.length * repeat;
  if (!Number.isSafeInteger(clipCount)) throw new Error("The requested clip count is too large.");
  const runs = sentences.flatMap((sentence) => Array.from({ length: repeat }, (_, i) => ({
    ...sentence, run: i + 1, clipId: `${sentence.id}-run-${i + 1}`,
  })));
  await mustBeNew(join(out, "results.json"));
  for (const { clipId } of runs) {
    for (const suffix of [".wav", ".partial.wav", ".http.wav"]) await mustBeNew(join(out, "audio", clipId + suffix));
  }
  const client = new KalpaClient({ apiKey: getApiKey() });
  const info = await client.getInfo();
  console.log("Kalpa limits:");
  console.log(JSON.stringify(info.limits, null, 2));
  const voice = await client.resolveVoice(values.voice, DEFAULT_MODEL);
  const result: ResultsFile = { metadata: {
    date: new Date().toISOString(), model: DEFAULT_MODEL, voice: voice.name, voiceId: voice.id,
    limits: info.limits, nodeVersion: process.version, regionNote: values.region,
    sentenceCount: sentences.length, repeat, clipCount, inputFile: values.input,
    fixtureSha256: createHash("sha256").update(fixture).digest("hex"),
    generationDefaults: info.defaults,
  }, results: [] };
  await mkdir(join(out, "audio"), { recursive: true });
  const checkpoint = async () => {
    const temp = join(out, "results.json.tmp");
    await writeFile(temp, JSON.stringify(result, null, 2) + "\n");
    await rename(temp, join(out, "results.json"));
  };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let failed = 0;
  try {
    await checkpoint();
    for (const [index, sentence] of runs.entries()) {
      if (controller.signal.aborted) break;
      const chunks: Buffer[] = [];
      let summary: StreamSummary | undefined;
      try {
        for await (const event of client.streamTts({ voice: voice.name, text: sentence.text, signal: controller.signal })) {
          if (event.type === "audio") chunks.push(event.pcm);
          else summary = event;
        }
      } catch (error) {
        summary = { type: "summary", connectMs: null, ttfaMs: null, totalMs: null,
          audioSeconds: 0, bytes: 0, sampleRate: 24000, model: DEFAULT_MODEL, voiceId: voice.id,
          status: "failed", attempts: error instanceof KalpaApiError ? error.attempts : 0, error: failure(error) };
      }
      if (!summary) throw new Error("Stream did not produce a final summary.");
      const { type: _type, ...ws } = summary;
      const row: ResultRow = { ...sentence, ws };
      const pcm = Buffer.concat(chunks);
      if (pcm.length > 0 && pcm.length % 2 === 0) {
        const file = `audio/${sentence.clipId}${ws.status === "completed" ? "" : ".partial"}.wav`;
        await writeFile(join(out, file), pcmToWav(pcm, ws.sampleRate), { flag: "wx" });
        row.ws.audioFile = file;
      }
      if (ws.status === "completed") {
        result.metadata.model = ws.model;
        result.metadata.voiceId = ws.voiceId;
      } else failed++;
      if (values.http && !controller.signal.aborted) {
        let http: HttpResult;
        try {
          const response = await client.tts({ voice: voice.name, text: sentence.text });
          const file = `audio/${sentence.clipId}.http.wav`;
          await writeFile(join(out, file), response.wav, { flag: "wx" });
          http = { totalMs: response.totalMs, audioSeconds: response.audioSeconds, status: "completed", attempts: response.attempts, audioFile: file };
        } catch (error) {
          http = { totalMs: null, audioSeconds: 0, status: "failed", error: failure(error), attempts: error instanceof KalpaApiError ? error.attempts : 0 };
          failed++;
        }
        row.http = http;
      }
      result.results.push(row);
      await checkpoint();
      console.log(`[${index + 1}/${clipCount}] ${sentence.clipId}: ${ws.status}; TTFA ${ws.ttfaMs === null ? "n/a" : `${Math.round(ws.ttfaMs)} ms`}; attempts ${ws.attempts}${ws.error ? `; ${ws.error.type}: ${ws.error.message}` : ""}`);
      // Account-level failures cannot improve by spending another sentence's request.
      if (ws.error && ["authentication_error", "allowance_exhausted", "account_suspended"].includes(ws.error.type)) break;
    }
    if (controller.signal.aborted || result.results.length !== clipCount) result.metadata.interrupted = true;
    await checkpoint();
    console.log(`Saved ${result.results.length}/${clipCount} results to ${join(out, "results.json")}. Failures: ${failed}.`);
    if (controller.signal.aborted) process.exitCode = 130;
    else if (failed || result.results.length !== clipCount) process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

if (isMain(import.meta.url)) runStress().catch(printError);
