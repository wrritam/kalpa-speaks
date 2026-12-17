import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function isMain(url: string): boolean {
  return !!process.argv[1] && url === pathToFileURL(resolve(process.argv[1])).href;
}

export function printError(error: unknown): void {
  let message = error instanceof Error ? error.message : String(error);
  const key = process.env.KALPA_API_KEY?.trim();
  if (key) message = message.replaceAll(key, "[redacted]");
  console.error(message);
  process.exitCode = 1;
}
