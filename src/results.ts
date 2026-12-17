import type { GenerationParams, Limits, StreamError, StreamSummary } from "./client.js";

export interface Sentence { id: string; category: string; text: string }
export type WsResult = Omit<StreamSummary, "type"> & { audioFile?: string };
export interface HttpResult {
  totalMs: number | null;
  audioSeconds: number;
  status: "completed" | "failed";
  attempts: number;
  error?: StreamError;
  audioFile?: string;
}
// run/clipId are optional so reports can still read the original single-run files.
export interface ResultRow extends Sentence { run?: number; clipId?: string; ws: WsResult; http?: HttpResult }
export interface ResultsFile {
  metadata: {
    date: string; model: string; voice: string; voiceId: string; limits: Limits;
    nodeVersion: string; regionNote: string; sentenceCount: number;
    repeat?: number; clipCount?: number; inputFile?: string;
    fixtureSha256: string; generationDefaults: GenerationParams; interrupted?: boolean;
  };
  results: ResultRow[];
}

export function parseSentences(value: unknown): Sentence[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Sentence fixture must be a nonempty array.");
  const seen = new Set<string>();
  for (const item of value as Sentence[]) {
    if (!item || typeof item.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(item.id) ||
        seen.has(item.id) || typeof item.category !== "string" || !item.category.trim() ||
        typeof item.text !== "string" || !item.text.trim() || Array.from(item.text).length > 8000) {
      throw new Error("Each sentence needs a unique safe id, category, and 1–8000 characters of text.");
    }
    seen.add(item.id);
  }
  return value as Sentence[];
}

export function latencyStats(rows: ResultRow[]): { n: number; median: number | null; p95: number | null } {
  const times = rows.filter((r) => r.ws.status === "completed" && r.ws.ttfaMs !== null &&
    Number.isFinite(r.ws.ttfaMs) && r.ws.ttfaMs >= 0).map((r) => r.ws.ttfaMs!).sort((a, b) => a - b);
  const n = times.length;
  if (!n) return { n: 0, median: null, p95: null };
  const mid = Math.floor(n / 2);
  return { n, median: n % 2 ? times[mid]! : (times[mid - 1]! + times[mid]!) / 2, p95: times[Math.ceil(0.95 * n) - 1]! };
}
