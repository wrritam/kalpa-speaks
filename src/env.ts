import { config } from "dotenv";

// A real environment variable takes precedence over .env.
config({ quiet: true });

export function getApiKey(): string {
  const key = process.env.KALPA_API_KEY?.trim();
  if (!key || key === "your_kalpa_api_key_here") {
    throw new Error("Set KALPA_API_KEY in .env or in your environment.");
  }
  return key;
}
