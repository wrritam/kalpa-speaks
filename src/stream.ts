import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import type { TtsOptions, Voice } from "./client.js";

export interface StreamOptions extends TtsOptions { signal?: AbortSignal }
export interface StreamError { type: string; message: string }
export interface StreamSummary {
  type: "summary";
  connectMs: number | null;
  ttfaMs: number | null;
  totalMs: number | null;
  audioSeconds: number;
  bytes: number;
  sampleRate: number;
  model: string;
  voiceId: string;
  status: "completed" | "cancelled" | "failed";
  attempts: number;
  requestId?: string;
  responseId?: string;
  error?: StreamError;
}
export type StreamEvent = { type: "audio"; pcm: Buffer; tMs: number; sampleRate: number } | StreamSummary;
export interface StreamTransport {
  apiKey: string;
  createSocket: (url: string) => WebSocket;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
}
type AttemptSummary = StreamSummary & { retryable: boolean; retryAfterMs: number };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  return value as Record<string, unknown>;
}

/** Parse only the fields used by this client; new provider message types remain compatible. */
export function parseStreamMessage(raw: string): Record<string, unknown> {
  const message = object(JSON.parse(raw));
  if (typeof message.type !== "string") throw new Error("Missing WebSocket message type.");
  return message;
}

const retryTypes = new Set(["rate_limit_exceeded", "concurrency_limit_exceeded", "overloaded", "service_unavailable", "internal_error", "inference_error", "network_error"]);
const closeTypes: Record<number, string> = {
  4400: "invalid_request", 4401: "authentication_error", 4402: "allowance_exhausted",
  4403: "account_suspended", 4404: "not_found", 4408: "timeout", 4429: "rate_limit_exceeded",
  4503: "service_unavailable", 1011: "internal_error",
};

function namedRetryDelay(message: string): number {
  const match = /retry\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|s)\b/i.exec(message);
  return match ? Number(match[1]) * (match[2]!.startsWith("m") ? 1 : 1000) : 0;
}

async function* attemptStream(
  options: StreamOptions, voice: Voice, model: string, transport: StreamTransport, attempt: number,
): AsyncGenerator<StreamEvent | AttemptSummary> {
  const createdAt = performance.now();
  let connectMs: number | null = null;
  let flushedAt: number | null = null;
  let ttfaMs: number | null = null;
  let bytes = 0;
  let sampleRate = options.sampleRate ?? 24000;
  let actualModel = model;
  let responseId: string | undefined;
  let settled = false;
  let wake: (() => void) | undefined;
  const queue: (StreamEvent | AttemptSummary)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let socket: WebSocket | undefined;
  const redact = (s: string) => s.replaceAll(transport.apiKey, "[redacted]");
  const push = (event: StreamEvent | AttemptSummary) => { queue.push(event); wake?.(); wake = undefined; };

  const shutdown = (cancel: boolean) => {
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) {
      if (cancel && flushedAt !== null) socket.send(JSON.stringify({ type: "cancelResponse" }));
      const closing = socket;
      const forceClose = setTimeout(() => closing.terminate(), 1000);
      forceClose.unref();
      closing.once("close", () => clearTimeout(forceClose));
      socket.close();
    } else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  };
  const finish = (status: StreamSummary["status"], error?: StreamError, retryable = false, retryAfterMs = 0, requestId?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    push({ type: "summary", connectMs, ttfaMs,
      totalMs: status === "completed" || status === "cancelled" && !error
        ? flushedAt === null ? null : performance.now() - flushedAt : null,
      audioSeconds: bytes / (sampleRate * 2), bytes, sampleRate,
      model: actualModel, voiceId: voice.id, status, attempts: attempt,
      ...(responseId ? { responseId } : {}), ...(requestId ? { requestId } : {}),
      ...(error ? { error: { type: error.type, message: redact(error.message) } } : {}),
      retryable, retryAfterMs,
    });
    shutdown(status !== "completed");
  };
  const fail = (type: string, message: string, retryable = retryTypes.has(type), retryAfterMs = 0, requestId?: string) =>
    finish("failed", { type, message }, retryable, retryAfterMs, requestId);
  const abort = () => finish("cancelled", { type: "aborted", message: "Generation cancelled by the caller." });

  try {
    if (options.signal?.aborted) abort();
    else {
      options.signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => fail("timeout", "WebSocket session was not ready within the connection timeout.", true), transport.connectTimeoutMs);
      socket = transport.createSocket(`wss://api.kalpalabs.ai/v1/tts/${encodeURIComponent(voice.id)}/stream`);
      socket.on("open", () => {
        if (settled) return;
        socket!.send(JSON.stringify({ type: "initializeConnection", api_key: transport.apiKey,
          model, output_format: "pcm_s16le", sample_rate: options.sampleRate ?? 24000,
          ...(options.params ? { params: options.params } : {}),
        }));
      });
      socket.on("message", (raw) => {
        if (settled) return;
        try {
          const message = parseStreamMessage(raw.toString());
          if (message.type === "sessionCreated") {
            if (flushedAt !== null) throw new Error("Received a duplicate session.");
            if (typeof message.sample_rate !== "number" || !Number.isInteger(message.sample_rate) ||
                message.sample_rate < 8000 || message.sample_rate > 48000 ||
                message.channels !== undefined && message.channels !== 1 ||
                message.voice_id !== voice.id || typeof message.model !== "string") {
              throw new Error("Invalid session audio format, voice, or model.");
            }
            sampleRate = message.sample_rate;
            actualModel = message.model;
            connectMs = performance.now() - createdAt;
            clearTimeout(timer);
            flushedAt = performance.now();
            timer = setTimeout(() => fail("timeout", "Generation exceeded the response timeout.", true), transport.responseTimeoutMs);
            socket!.send(JSON.stringify({ type: "sendText", text: options.text, flush: true }));
          } else if (message.type === "responseCreated") {
            if (flushedAt === null || typeof message.response_id !== "string") throw new Error("Unexpected responseCreated.");
            responseId = message.response_id;
          } else if (message.type === "responseAudio") {
            if (flushedAt === null) throw new Error("Audio arrived before sessionCreated.");
            if (responseId && message.response_id !== responseId) throw new Error("Audio belongs to another response.");
            const tMs = performance.now() - flushedAt;
            if (typeof message.pcm_b64 !== "string" || message.pcm_b64.length === 0 ||
                message.pcm_b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.pcm_b64)) {
              throw new Error("Invalid base64 PCM audio.");
            }
            const pcm = Buffer.from(message.pcm_b64, "base64");
            ttfaMs ??= tMs;
            bytes += pcm.length;
            if (bytes > 26_214_400) throw new Error("Audio exceeds the 25 MiB client limit.");
            push({ type: "audio", pcm, tMs, sampleRate });
          } else if (message.type === "responseDone") {
            if (flushedAt === null || responseId && message.response_id !== responseId ||
                !["completed", "cancelled"].includes(String(message.status))) throw new Error("Unexpected responseDone.");
            if (bytes % 2 !== 0 || message.status === "completed" && bytes === 0) throw new Error("Response has incomplete or empty PCM audio.");
            finish(message.status as "completed" | "cancelled", undefined, false, 0,
              typeof message.request_id === "string" ? message.request_id : undefined);
          } else if (message.type === "error") {
            const detail = object(message.error);
            const type = typeof detail.type === "string" ? detail.type : "unknown_error";
            const text = typeof detail.message === "string" ? detail.message : "Kalpa stream failed.";
            fail(type, text, retryTypes.has(type), namedRetryDelay(text),
              typeof detail.request_id === "string" ? detail.request_id : undefined);
          }
        } catch (error) { fail("invalid_response", error instanceof Error ? error.message : "Invalid provider message.", false); }
      });
      socket.on("unexpected-response", (_request, response) => {
        const status = response.statusCode ?? 0;
        const retryAfter = response.headers["retry-after"];
        const header = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
        const seconds = Number(header);
        const delay = header ? Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now() : 0;
        response.resume();
        fail(status === 429 ? "rate_limit_exceeded" : status === 503 ? "service_unavailable" : `http_${status}`,
          `WebSocket upgrade returned HTTP ${status}.`, status === 429 || status === 503, Math.max(0, delay || 0));
      });
      socket.on("error", (error) => { if (!settled) fail("network_error", error.message); });
      socket.on("close", (code, reason) => {
        if (!settled) fail(closeTypes[code] ?? "unexpected_close", `Socket closed (${code})${reason.length ? `: ${reason.toString()}` : ""}`,
          [1011, 4408, 4429, 4503].includes(code));
      });
    }
    while (true) {
      if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; });
      const event = queue.shift();
      if (!event) continue;
      yield event;
      if (event.type === "summary") break;
    }
  } catch (error) {
    fail("network_error", error instanceof Error ? error.message : "Could not open WebSocket.");
    const final = queue.find((e) => e.type === "summary");
    if (final) yield final;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    if (!settled) { settled = true; shutdown(true); }
  }
}

/** One connection per attempt, one flush. Audio already exposed to a consumer is never replayed. */
export async function* streamSpeech(
  options: StreamOptions, voice: Voice, model: string, transport: StreamTransport,
): AsyncGenerator<StreamEvent> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    let summary: AttemptSummary | undefined;
    for await (const event of attemptStream(options, voice, model, transport, attempt)) {
      if (event.type === "audio") yield event;
      else summary = event as AttemptSummary;
    }
    if (!summary) throw new Error("Stream ended without a summary.");
    const { retryable, retryAfterMs, ...publicSummary } = summary;
    if (summary.status !== "failed" || summary.bytes > 0 || !retryable || attempt === 3) {
      yield publicSummary;
      return;
    }
    try {
      await sleep(Math.max(500 * 2 ** (attempt - 1), retryAfterMs), undefined,
        options.signal ? { signal: options.signal } : {});
    } catch {
      yield { ...publicSummary, status: "cancelled", error: { type: "aborted", message: "Cancelled during retry backoff." } };
      return;
    }
  }
}
