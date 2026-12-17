import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_VOICE, KalpaApiError, KalpaClient } from "./client.js";
import { getApiKey } from "./env.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      voice: { type: "string", default: DEFAULT_VOICE },
      text: { type: "string", default: "Aapka order ₹1,499 ka hai, aur COD charge ₹50 alag se lagega." },
      out: { type: "string", default: "out/sample.wav" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log(`Usage: npm run sample -- [--voice "${DEFAULT_VOICE}"] [--text "Your Hinglish sentence"] [--out out/sample.wav]`);
    return;
  }
  const output = resolve(values.out);
  if (!output.toLowerCase().endsWith(".wav")) throw new Error("--out must end in .wav.");
  try {
    await access(output);
    throw new Error(`Output already exists: ${output}. Choose another --out path.`);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const client = new KalpaClient({ apiKey: getApiKey() });
  const info = await client.getInfo();
  console.log("Kalpa limits:");
  console.log(JSON.stringify(info.limits, null, 2));
  console.log(`Requesting one HTTP clip with voice "${values.voice}"...`);
  const result = await client.tts({ voice: values.voice, text: values.text });
  await mkdir(dirname(output), { recursive: true });
  // Refuse to overwrite existing recordings or an accidentally selected source file.
  await writeFile(output, result.wav, { flag: "wx" });
  console.log(`Saved ${output}`);
  console.log(JSON.stringify({
    model: result.model, voice: result.voice.name, voiceId: result.voice.id,
    sampleRate: result.sampleRate, audioSeconds: result.audioSeconds, bytes: result.wav.length,
    httpTotalMs: Math.round(result.totalMs), attempts: result.attempts, requestId: result.requestId,
  }, null, 2));
  console.log("HTTP total measures the successful POST through full JSON receipt; it is not TTFA.");
  console.log("Play this WAV and confirm it sounds right before proceeding to step 3.");
}

main().catch((error: unknown) => {
  let message = error instanceof Error ? error.message : "Sample generation failed.";
  const key = process.env.KALPA_API_KEY?.trim();
  if (key) message = message.replaceAll(key, "[redacted]");
  console.error(message);
  if (error instanceof KalpaApiError) {
    console.error(`Type: ${error.type}; HTTP status: ${error.status ?? "none"}; attempts: ${error.attempts}`);
  }
  process.exitCode = 1;
});
