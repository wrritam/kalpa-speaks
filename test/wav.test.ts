import { describe, expect, it } from "vitest";
import { inspectWav } from "../src/wav.js";
import { wavFixture } from "./fixtures.js";

describe("WAV validation", () => {
  it("reads sample rate and duration from PCM bytes", () => {
    expect(inspectWav(wavFixture())).toEqual({ sampleRate: 24000, dataBytes: 480, audioSeconds: 0.01 });
  });

  it("accepts additional chunks, including odd-length padding", () => {
    const original = wavFixture();
    const junk = Buffer.alloc(12);
    junk.write("JUNK");
    junk.writeUInt32LE(3, 4);
    const wav = Buffer.concat([original.subarray(0, 36), junk, original.subarray(36)]);
    wav.writeUInt32LE(wav.length - 8, 4);
    expect(inspectWav(wav).dataBytes).toBe(480);
  });

  it.each([Buffer.alloc(0), Buffer.from("not a wave"), wavFixture().subarray(0, 50)])(
    "rejects missing or truncated WAV data (%#)", (bytes) => {
      expect(() => inspectWav(bytes)).toThrow();
    },
  );

  it("rejects compressed audio or stereo PCM", () => {
    const wav = wavFixture();
    wav.writeUInt16LE(2, 22);
    expect(() => inspectWav(wav)).toThrow("16-bit mono PCM");
    wav.writeUInt16LE(1, 22);
    wav.writeUInt16LE(3, 20);
    expect(() => inspectWav(wav)).toThrow("16-bit mono PCM");
  });

  it("rejects incomplete sample data", () => {
    const wav = wavFixture();
    wav.writeUInt32LE(479, 40);
    expect(() => inspectWav(wav)).toThrow("complete 16-bit samples");
  });
});
