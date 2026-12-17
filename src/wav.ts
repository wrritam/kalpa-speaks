export interface WavInfo {
  sampleRate: number;
  dataBytes: number;
  audioSeconds: number;
}

export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
    throw new Error("Sample rate must be an integer between 8000 and 48000 Hz.");
  }
  if (pcm.length % 2 !== 0 || pcm.length > 0xffffffff - 36) throw new Error("Invalid PCM byte length.");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Validate the actual RIFF chunks instead of assuming a fixed 44-byte header. */
export function inspectWav(wav: Buffer): WavInfo {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" ||
      wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Expected a RIFF/WAVE file.");
  }
  const end = wav.readUInt32LE(4) + 8;
  if (end !== wav.length) throw new Error("WAV size does not match its RIFF header.");

  let sampleRate: number | undefined;
  let dataBytes = 0;
  let offset = 12;
  while (offset < end) {
    if (offset + 8 > end) throw new Error("Truncated WAV chunk header.");
    const kind = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const next = start + size + (size % 2);
    if (next > end) throw new Error("Truncated WAV chunk.");
    if (kind === "fmt ") {
      if (size < 16 || wav.readUInt16LE(start) !== 1 ||
          wav.readUInt16LE(start + 2) !== 1 || wav.readUInt16LE(start + 14) !== 16) {
        throw new Error("Expected 16-bit mono PCM WAV audio.");
      }
      sampleRate = wav.readUInt32LE(start + 4);
      if (sampleRate === 0 || wav.readUInt16LE(start + 12) !== 2 ||
          wav.readUInt32LE(start + 8) !== sampleRate * 2) {
        throw new Error("Invalid PCM WAV format fields.");
      }
    }
    if (kind === "data") {
      if (size % 2 !== 0) throw new Error("PCM WAV data must contain complete 16-bit samples.");
      dataBytes += size;
    }
    offset = next;
  }
  if (sampleRate === undefined || dataBytes === 0) {
    throw new Error("WAV must contain a PCM format and nonempty audio data.");
  }
  return { sampleRate, dataBytes, audioSeconds: dataBytes / (sampleRate * 2) };
}
