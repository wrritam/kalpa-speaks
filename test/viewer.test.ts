import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildViewer } from "../viewer/build.js";
import type { ViewerSentence } from "../viewer/build.js";
import { wavFixture } from "./fixtures.js";

const dirs: string[] = [];
afterEach(async () => { for (const path of dirs.splice(0)) await rm(path, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "kalpa-viewer-")); dirs.push(root);
  const audioDir = join(root, "audio"), outputDir = join(root, "public");
  await mkdir(audioDir);
  const results = [];
  for (let index = 1; index <= 28; index++) {
    const id = `d${String(index).padStart(2, "0")}`;
    for (let run = 1; run <= 3; run++) {
      const audioFile = `audio/${id}-run-${run}.wav`;
      await writeFile(join(root, audioFile), wavFixture());
      results.push({ id, category: "date test", text: 'Delivery 17 दिसंबर 2026, "subah".', run,
        ws: { audioFile, ttfaMs: 100 + run, totalMs: 500 + run, audioSeconds: 0.01, status: "completed" } });
    }
  }
  const resultsPath = join(root, "results.json");
  await writeFile(resultsPath, JSON.stringify({ results: results.reverse() }));
  return { root, resultsPath, outputDir, results };
}

describe("static date viewer build", () => {
  it("packages all 84 clips, groups/sorts runs and preserves exact text and timings", async () => {
    const fixtureData = await fixture();
    const summary = await buildViewer(fixtureData);
    expect(summary).toMatchObject({ sentences: 28, clips: 84, missing: [] });
    const data = JSON.parse(await readFile(join(fixtureData.outputDir, "data.json"), "utf8")) as ViewerSentence[];
    expect(data.map((item) => item.id)).toEqual(Array.from({ length: 28 }, (_, i) => `d${String(i + 1).padStart(2, "0")}`));
    expect(data[0]).toEqual({ id: "d01", category: "date test", text: 'Delivery 17 दिसंबर 2026, "subah".',
      runs: [1, 2, 3].map((run) => ({ run, audio: `audio/d01-run-${run}.wav`, ttfaMs: 100 + run,
        totalMs: 500 + run, audioSeconds: 0.01, status: "completed" })) });
    expect(await readdir(join(fixtureData.outputDir, "audio"))).toHaveLength(84);
    expect(await readFile(join(fixtureData.outputDir, "audio/d28-run-3.wav"))).toEqual(wavFixture());
    expect(await readdir(fixtureData.outputDir)).toEqual(["app.js", "audio", "data.json", "index.html", "styles.css"]);
  });

  it("lists every missing clip and preserves the previous generated viewer", async () => {
    const data = await fixture();
    await mkdir(data.outputDir); await writeFile(join(data.outputDir, "keep.txt"), "previous viewer");
    await rm(join(data.root, "audio/d01-run-1.wav")); await rm(join(data.root, "audio/d28-run-3.wav"));
    await expect(buildViewer(data)).rejects.toThrow(/Missing audio clips \(2\):[\s\S]*d28[\s\S]*d01/);
    expect(await readFile(join(data.outputDir, "keep.txt"), "utf8")).toBe("previous viewer");
  });

  it("rejects duplicate runs instead of silently replacing recordings", async () => {
    const data = await fixture();
    data.results[0] = data.results[1]!;
    await writeFile(data.resultsPath, JSON.stringify({ results: data.results }));
    await expect(buildViewer(data)).rejects.toThrow("Duplicate result");
  });
});
