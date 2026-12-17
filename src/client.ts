import { performance } from "node:perf_hooks";
import { inspectWav } from "./wav.js";
import WebSocket from "ws";
import { streamSpeech } from "./stream.js";
import type { StreamEvent, StreamOptions, StreamTransport } from "./stream.js";
export type { StreamEvent, StreamOptions, StreamSummary, StreamError } from "./stream.js";

export const DEFAULT_MODEL = "kalpa-tts-1";
export const DEFAULT_VOICE = "Arjun (hindi)";
const API_URL = "https://api.kalpalabs.ai";
const MAX_ATTEMPTS = 3;

export interface Voice {
  id: string;
  name: string;
  gender: string;
  models: string[];
}

export interface Model {
  id: string;
  display_name: string;
  default: boolean;
  description: string;
  languages: string[];
}

export interface Limits {
  max_text_chars: number;
  rate_limit_rpm: number;
  rate_limit_burst: number;
  max_concurrent_generations?: number | null;
  [key: string]: unknown;
}

export interface ApiInfo {
  backend: { name: string; kind: string; ready: boolean; sample_rate: number; detail: string };
  defaults: GenerationParams;
  limits: Limits;
  param_schema: Record<string, unknown>[];
}

export interface GenerationParams {
  temperature?: number;
  acoustic_temperature?: number | null;
  audio_quality?: "low" | "medium" | "high";
}

export interface TtsOptions {
  voice: string;
  text: string;
  model?: string;
  sampleRate?: number;
  params?: GenerationParams;
}

export interface TtsResult {
  wav: Buffer;
  model: string;
  voice: Voice;
  sampleRate: number;
  audioSeconds: number;
  /** Successful POST dispatch through full JSON receipt, excluding voice lookup and retries. */
  totalMs: number;
  attempts: number;
  status: "completed";
  requestId?: string;
  usage: { input_chars: number; output_audio_seconds: number };
}

interface TtsResponse {
  model: string;
  request_id?: string;
  audio: { data_b64: string; sample_rate: number; format?: string };
  usage: TtsResult["usage"];
}

export class KalpaApiError extends Error {
  constructor(
    message: string,
    public readonly type: string,
    public readonly attempts: number,
    public readonly status?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "KalpaApiError";
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function retryDelay(header: string | null, attempt: number): number {
  const backoff = 500 * 2 ** (attempt - 1);
  if (header === null || header.trim() === "") return backoff;
  const seconds = Number(header);
  const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(requested) ? Math.max(backoff, requested) : backoff;
}

export class KalpaClient {
  private readonly apiKey: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly streamTransport: StreamTransport;
  private readonly voiceCatalog = new Map<string, Voice[]>();

  constructor(options: { apiKey: string; fetch?: typeof fetch; timeoutMs?: number;
    createSocket?: (url: string) => WebSocket; connectTimeoutMs?: number; responseTimeoutMs?: number }) {
    this.apiKey = options.apiKey.trim();
    if (!this.apiKey) throw new Error("KALPA_API_KEY is required.");
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("timeoutMs must be a positive integer.");
    }
    this.streamTransport = { apiKey: this.apiKey,
      createSocket: options.createSocket ?? ((url) => new WebSocket(url, { maxPayload: 4 * 1024 * 1024 })),
      connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
      responseTimeoutMs: options.responseTimeoutMs ?? 30_000,
    };
    for (const value of [this.streamTransport.connectTimeoutMs, this.streamTransport.responseTimeoutMs]) {
      if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error("Stream timeouts must be positive integers within the timer range.");
    }
  }

  private redact(message: string): string {
    return message.replaceAll(this.apiKey, "[redacted]");
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<{
    body: T; totalMs: number; attempts: number; requestId?: string;
  }> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const signal = AbortSignal.timeout(this.timeoutMs);
      const started = performance.now();
      let response: Response;
      let body: unknown;
      try {
        response = await this.fetch(`${API_URL}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: "application/json",
            ...(init.body ? { "Content-Type": "application/json" } : {}),
          },
          signal,
        });
        // Error pages may be empty or non-JSON; retain the HTTP status in that case.
        try {
          body = await response.json();
        } catch (error) {
          if (response.ok || signal.aborted) throw error;
        }
      } catch (error) {
        const type = signal.aborted ? "timeout" : error instanceof SyntaxError ? "invalid_response" : "network_error";
        const message = signal.aborted ? `Kalpa request timed out after ${this.timeoutMs} ms.`
          : error instanceof Error ? error.message : "Kalpa request failed.";
        throw new KalpaApiError(this.redact(message), type, attempt);
      }

      const totalMs = performance.now() - started;
      const requestId = response.headers.get("x-request-id");
      if (response.ok) {
        return { body: body as T, totalMs, attempts: attempt, ...(requestId ? { requestId } : {}) };
      }

      const detail = record(record(body).error);
      const type = typeof detail.type === "string" ? detail.type : `http_${response.status}`;
      const message = typeof detail.message === "string" ? detail.message : `Kalpa returned HTTP ${response.status}.`;
      const errorId = typeof detail.request_id === "string" ? detail.request_id : requestId ?? undefined;
      if (![429, 503].includes(response.status) || attempt === MAX_ATTEMPTS) {
        throw new KalpaApiError(this.redact(message), type, attempt, response.status, errorId);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelay(response.headers.get("retry-after"), attempt)));
    }
    throw new Error("Unreachable retry state.");
  }

  async listVoices(model = DEFAULT_MODEL): Promise<Voice[]> {
    const { body } = await this.request<{ data: Voice[] }>(`/v1/voices?model=${encodeURIComponent(model)}`);
    if (!Array.isArray(body?.data) || body.data.some((v) =>
      !v || typeof v.id !== "string" || typeof v.name !== "string" || !Array.isArray(v.models))) {
      throw new Error("Kalpa returned an invalid voice catalog.");
    }
    this.voiceCatalog.set(model, body.data);
    return body.data;
  }

  async listModels(): Promise<Model[]> {
    const { body } = await this.request<{ data: Model[] }>("/v1/models");
    if (!Array.isArray(body?.data)) throw new Error("Kalpa returned an invalid model catalog.");
    return body.data;
  }

  async getInfo(): Promise<ApiInfo> {
    const { body } = await this.request<ApiInfo>("/v1/info");
    if (!body?.limits || typeof body.limits !== "object") throw new Error("Kalpa returned no limits.");
    return body;
  }

  async resolveVoice(name: string, model = DEFAULT_MODEL): Promise<Voice> {
    const voices = this.voiceCatalog.get(model) ?? await this.listVoices(model);
    const voice = voices.find((v) => v.name.toLowerCase() === name.trim().toLowerCase());
    if (!voice) {
      const names = voices.map((v) => v.name).sort().join(", ") || "(none)";
      throw new Error(`Voice "${name}" is unavailable for ${model}. Available voices: ${names}`);
    }
    return voice;
  }

  async tts(options: TtsOptions): Promise<TtsResult> {
    if (!options.text.trim() || Array.from(options.text).length > 8000) {
      throw new Error("Text must contain 1–8000 characters and cannot be whitespace-only.");
    }
    const model = options.model ?? DEFAULT_MODEL;
    const voice = await this.resolveVoice(options.voice, model);
    const result = await this.request<TtsResponse>(`/v1/tts/${encodeURIComponent(voice.id)}`, {
      method: "POST",
      body: JSON.stringify({
        text: options.text,
        model,
        output_format: "wav",
        ...(options.sampleRate !== undefined ? { sample_rate: options.sampleRate } : {}),
        ...(options.params !== undefined ? { params: options.params } : {}),
      }),
    });

    try {
      const { body } = result;
      const encoded = body?.audio?.data_b64;
      if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new Error("Kalpa returned invalid base64 audio.");
      }
      const wav = Buffer.from(encoded, "base64");
      const info = inspectWav(wav);
      if (info.sampleRate !== body.audio.sample_rate) throw new Error("WAV and response sample rates disagree.");
      if (typeof body.model !== "string" || !body.usage ||
          !Number.isFinite(body.usage.output_audio_seconds) || !Number.isFinite(body.usage.input_chars)) {
        throw new Error("Kalpa returned invalid model or usage metadata.");
      }
      const requestId = body.request_id ?? result.requestId;
      return {
        wav, voice, model: body.model, sampleRate: info.sampleRate,
        audioSeconds: info.audioSeconds, totalMs: result.totalMs, attempts: result.attempts,
        status: "completed", usage: body.usage,
        ...(requestId ? { requestId } : {}),
      };
    } catch (error) {
      throw new KalpaApiError(this.redact(error instanceof Error ? error.message : "Invalid WAV response."),
        "invalid_response", result.attempts, 200, result.requestId);
    }
  }

  async *streamTts(options: StreamOptions): AsyncGenerator<StreamEvent> {
    if (!options.text.trim() || Array.from(options.text).length > 8000) {
      throw new Error("Text must contain 1–8000 characters and cannot be whitespace-only.");
    }
    const model = options.model ?? DEFAULT_MODEL;
    const voice = await this.resolveVoice(options.voice, model);
    yield* streamSpeech(options, voice, model, this.streamTransport);
  }
}
