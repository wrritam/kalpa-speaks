// Synthetic silence for protocol/container tests, never presented as a Kalpa clip.
export function wavFixture(): Buffer {
  const dataBytes = 480;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}

export const voice = { id: "voice-id-from-catalog", name: "Arjun", gender: "masculine", models: ["kalpa-tts-1"] };
export const limits = { max_text_chars: 8000, rate_limit_rpm: 600, rate_limit_burst: 10, max_concurrent_generations: 1 };

export function synthesisResponse() {
  return {
    request_id: "test-request", model: "kalpa-tts-1",
    audio: { data_b64: wavFixture().toString("base64"), sample_rate: 24000, format: "wav" },
    usage: { input_chars: 12, output_audio_seconds: 0.01 },
  };
}
