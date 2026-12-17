import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runStress } from "../src/stress.js";
import type { ResultsFile } from "../src/results.js";
import { inspectWav } from "../src/wav.js";
import { limits, voice, wavFixture } from "./fixtures.js";

const client = vi.hoisted(() => ({ getInfo: vi.fn(), resolveVoice: vi.fn(), streamTts: vi.fn(), tts: vi.fn() }));
vi.mock("../src/client.js", async (original) => ({
  ...await original<typeof import("../src/client.js")>(),
  KalpaClient: class {
    getInfo = client.getInfo; resolveVoice = client.resolveVoice;
    streamTts = client.streamTts; tts = client.tts;
  },
}));
vi.mock("../src/env.js", () => ({ getApiKey: () => "test-key" }));

const dirs: string[] = [];
let oldExitCode: typeof process.exitCode;
beforeEach(() => {
  oldExitCode = process.exitCode;
  vi.spyOn(console, "log").mockImplementation(() => {});
  Object.values(client).forEach((mock) => mock.mockReset());
  client.getInfo.mockResolvedValue({ limits, defaults: { temperature: 0.9 } });
  client.resolveVoice.mockResolvedValue(voice);
  let count = 0;
  client.streamTts.mockImplementation(async function* () {
    const index = ++count;
    yield { type: "audio", pcm: Buffer.from([index, 0, 0, 0]), tMs: 100 + index, sampleRate: 24000 };
    yield { type: "summary", connectMs: 50 + index, ttfaMs: 100 + index, totalMs: 500 + index,
      audioSeconds: 4 / 48000, bytes: 4, sampleRate: 24000, model: "kalpa-tts-1", voiceId: voice.id,
      status: "completed", attempts: 1 };
  });
  client.tts.mockResolvedValue({ wav: wavFixture(), totalMs: 700, audioSeconds: 0.01, attempts: 1 });
});
afterEach(async () => {
  process.exitCode = oldExitCode;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "kalpa-stress-")); dirs.push(dir);
  const input = join(dir, "test-dates.json"), out = join(dir, "out-dates");
  const sentences = [
    { id: "d01", category: "slash date", text: "Delivery 17/12/2026 ko hai." },
    { id: "d02", category: "Hindi month", text: "Delivery 17 दिसंबर 2026 ko hai." },
  ];
  await writeFile(input, JSON.stringify(sentences));
  return { dir, input, out, sentences };
}
const readResults = async (out: string) => JSON.parse(await readFile(join(out, "results.json"), "utf8")) as ResultsFile;

describe("stress CLI runs", () => {
  it("reads a custom input and writes three distinct recordings and timings per sentence", async () => {
    const { dir, input, out, sentences } = await fixture();
    await mkdir(join(dir, "original")); await writeFile(join(dir, "original/results.json"), "original thirty results");
    await runStress(["--input", input, "--repeat", "3", "--out", out]);
    const result = await readResults(out);
    expect(result.metadata).toMatchObject({ sentenceCount: 2, repeat: 3, clipCount: 6, inputFile: input });
    expect(result.results.map(({ id, run, clipId }) => ({ id, run, clipId }))).toEqual(
      sentences.flatMap(({ id }) => [1, 2, 3].map((run) => ({ id, run, clipId: `${id}-run-${run}` }))),
    );
    expect(result.results.map((r) => r.ws.ttfaMs)).toEqual([101, 102, 103, 104, 105, 106]);
    expect(result.results.map((r) => r.ws.totalMs)).toEqual([501, 502, 503, 504, 505, 506]);
    expect(result.results.every((r) => !Object.hasOwn(r, "http"))).toBe(true);
    for (const row of result.results) {
      expect(row.text).toBe(sentences.find((s) => s.id === row.id)!.text);
      expect(row.ws.audioFile).toBe(`audio/${row.clipId}.wav`);
      expect(inspectWav(await readFile(join(out, row.ws.audioFile!))).dataBytes).toBe(4);
    }
    expect(await readdir(join(out, "audio"))).toHaveLength(6);
    expect(await readFile(join(dir, "original/results.json"), "utf8")).toBe("original thirty results");
  });

  it("defaults to the original fixture and one recording per sentence", async () => {
    const { out } = await fixture();
    await runStress(["--out", out]);
    const original = JSON.parse(await readFile("test-sentences.json", "utf8"));
    const result = await readResults(out);
    expect(result.metadata).toMatchObject({ inputFile: "test-sentences.json", repeat: 1, sentenceCount: original.length, clipCount: original.length });
    expect(result.results.map(({ id, category, text }) => ({ id, category, text }))).toEqual(original);
    expect(result.results.every((row) => row.run === 1)).toBe(true);
  });

  it.each(["0", "-1", "1.5", "abc", "1e3", "9007199254740992"])("rejects invalid --repeat=%s before API calls", async (repeat) => {
    await expect(runStress([`--repeat=${repeat}`])).rejects.toThrow("positive whole number");
    expect(client.getInfo).not.toHaveBeenCalled();
  });

  it("refuses to overwrite results before spending API allowance", async () => {
    const { input, out } = await fixture();
    await mkdir(out); await writeFile(join(out, "results.json"), "keep this");
    await expect(runStress(["--input", input, "--repeat", "3", "--out", out])).rejects.toThrow("Output already exists");
    expect(client.getInfo).not.toHaveBeenCalled();
    expect(await readFile(join(out, "results.json"), "utf8")).toBe("keep this");
  });

  it("checks all run filenames before generating any clips", async () => {
    const { input, out } = await fixture();
    await mkdir(join(out, "audio"), { recursive: true }); await writeFile(join(out, "audio/d01-run-2.wav"), "keep this clip");
    await expect(runStress(["--input", input, "--repeat", "3", "--out", out])).rejects.toThrow("d01-run-2.wav");
    expect(client.getInfo).not.toHaveBeenCalled();
    expect(await readdir(join(out, "audio"))).toEqual(["d01-run-2.wav"]);
  });

  it("applies --limit to sentences before repeating and names HTTP recordings per run", async () => {
    const { input, out } = await fixture();
    await runStress(["--input", input, "--limit", "1", "--repeat", "2", "--http", "--out", out]);
    const result = await readResults(out);
    expect(result.metadata).toMatchObject({ sentenceCount: 1, repeat: 2, clipCount: 2 });
    expect(result.results.map((r) => r.http?.audioFile)).toEqual(["audio/d01-run-1.http.wav", "audio/d01-run-2.http.wav"]);
    expect(await readdir(join(out, "audio"))).toHaveLength(4);
    expect(client.tts).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed run as its own row and continues to the next run", async () => {
    const { input, out } = await fixture();
    client.streamTts.mockImplementationOnce(async function* () { throw new Error("Expected failure"); });
    await runStress(["--input", input, "--limit", "1", "--repeat", "3", "--out", out]);
    const result = await readResults(out);
    expect(result.results.map((row) => row.ws.status)).toEqual(["failed", "completed", "completed"]);
    expect(result.results[0]).toMatchObject({ id: "d01", run: 1, clipId: "d01-run-1", ws: { ttfaMs: null, error: { message: "Expected failure" } } });
    expect(process.exitCode).toBe(1);
  });
});
