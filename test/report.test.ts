import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateReport } from "../src/report.js";
import { latencyStats, parseSentences } from "../src/results.js";
import type { ResultRow, ResultsFile } from "../src/results.js";
import { limits, wavFixture } from "./fixtures.js";

const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

function row(id: string, ttfaMs: number | null, status: "completed" | "failed" = "completed"): ResultRow {
  return { id, category: "amounts", text: "Aapka order ₹499 ka hai.", ws: {
    connectMs: 50, ttfaMs, totalMs: 500, audioSeconds: 0.01, bytes: 480, sampleRate: 24000,
    model: "kalpa-tts-1", voiceId: "voice", status, attempts: 1, audioFile: `audio/${id}.wav`,
  } };
}

describe("stress data and report", () => {
  it("uses nearest-rank p95 and excludes failed clips and missing times", () => {
    const rows = Array.from({ length: 20 }, (_, i) => row(String(i), i + 1));
    rows.push(row("failed", 999, "failed"), row("missing", null));
    expect(latencyStats(rows)).toEqual({ n: 20, median: 10.5, p95: 19 });
    expect(latencyStats([])).toEqual({ n: 0, median: null, p95: null });
    expect(latencyStats([row("single", 0)])).toEqual({ n: 1, median: 0, p95: 0 });
  });

  it("rejects duplicate IDs and unsafe paths before spending API allowance", () => {
    const sentence = { id: "01", category: "amounts", text: "₹499" };
    expect(parseSentences([sentence])).toEqual([sentence]);
    expect(() => parseSentences([sentence, sentence])).toThrow();
    expect(() => parseSentences([{ ...sentence, id: "../outside" }])).toThrow();
  });

  async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), "kalpa-report-")); dirs.push(dir);
    await mkdir(join(dir, "audio"));
    await writeFile(join(dir, "audio/01.wav"), wavFixture());
    const file: ResultsFile = { metadata: { date: "2026-12-17", voice: "Arjun", voiceId: "voice", model: "kalpa-tts-1",
      limits, nodeVersion: "v20.19.0", regionNote: "not provided", sentenceCount: 1, fixtureSha256: "test", generationDefaults: {} },
      results: [row("01", 30)] };
    file.results[0]!.text = '</script><img src=x onerror="alert(1)">';
    const input = join(dir, "results.json"); const output = join(dir, "report.html");
    await writeFile(input, JSON.stringify(file));
    return { dir, input, output };
  }

  it("embeds playable WAVs, escapes user content and includes human ratings", async () => {
    const { input, output } = await fixture();
    expect(await generateReport(input, output)).toEqual({ embedded: true });
    const html = await readFile(output, "utf8");
    expect(html).toContain(`data:audio/wav;base64,${wavFixture().toString("base64")}`);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('\\u003c/script>');
    expect(html).toContain('value="Partly wrong"');
    expect(html).toContain('Download my ratings (JSON)');
  });

  it("warns and uses relative paths when inputs exceed the size limit", async () => {
    const { input, output } = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await generateReport(input, output, 1)).toEqual({ embedded: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("relative audio paths"));
    const html = await readFile(output, "utf8");
    expect(html).toContain('src="audio/01.wav"');
    expect(html).not.toContain('src="data:');
  });

  it("shows repeated clips separately with exact text, per-run timings and plain notes", async () => {
    const { input, output } = await fixture();
    const data = JSON.parse(await readFile(input, "utf8")) as ResultsFile;
    data.metadata.repeat = 3; data.metadata.clipCount = 3;
    data.results = [1, 2, 3].map((run) => ({ ...row("01", run * 100), run, clipId: `01-run-${run}`,
      text: "Delivery  १७/१२/२०२६\nko hai." }));
    await writeFile(input, JSON.stringify(data));
    await generateReport(input, output);
    const html = await readFile(output, "utf8");
    for (const run of [1, 2, 3]) {
      expect(html).toContain(`01-run-${run}`);
      expect(html).toContain(`Run ${run}`);
      expect(html).toContain(`${run * 100} ms`);
    }
    expect(html.match(/<textarea /g)).toHaveLength(3);
    expect(html).toContain("Delivery  १७/१२/२०२६\nko hai.");
    expect(html).toContain("3 recorded of 3 planned clips");
    expect(html).toContain("What I actually hear");
    expect(html).toContain("Connect: 50 ms");
    expect(html).toContain("Total: 500 ms");
  });
});
