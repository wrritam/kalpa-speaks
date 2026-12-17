import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { KalpaClient } from "../src/client.js";
import type { StreamEvent } from "../src/client.js";
import { parseStreamMessage } from "../src/stream.js";
import { pcmToWav, inspectWav } from "../src/wav.js";
import { voice } from "./fixtures.js";

/** In-memory provider: receives the real client protocol and sends server messages. */
class MockServerSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  sent: Record<string, unknown>[] = [];
  constructor(private handle: (message: Record<string, unknown>, socket: MockServerSocket) => void) { super(); }
  send(raw: string) { const message = JSON.parse(raw) as Record<string, unknown>; this.sent.push(message); this.handle(message, this); }
  message(message: Record<string, unknown>) { this.emit("message", Buffer.from(JSON.stringify(message))); }
  close() { this.readyState = WebSocket.CLOSED; this.emit("close", 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
  open() { this.readyState = WebSocket.OPEN; this.emit("open"); }
}

const session = { type: "sessionCreated", voice_id: voice.id, model: "kalpa-tts-1", sample_rate: 24000, channels: 1 };
const audio = { type: "responseAudio", response_id: "response-1", pcm_b64: Buffer.alloc(480).toString("base64") };
const done = { type: "responseDone", response_id: "response-1", status: "completed" };
const request = { voice: "Arjun", text: "Aapka order aa gaya." };

function setup(handle: (message: Record<string, unknown>, socket: MockServerSocket, attempt: number) => void,
  timeouts: { connectTimeoutMs?: number; responseTimeoutMs?: number } = {}) {
  const sockets: MockServerSocket[] = [];
  const client = new KalpaClient({ apiKey: "test-stream-key", ...timeouts,
    fetch: vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [voice] })),
    createSocket: () => {
      const attempt = sockets.length + 1;
      const socket = new MockServerSocket((message, s) => handle(message, s, attempt));
      sockets.push(socket);
      queueMicrotask(() => socket.open());
      return socket as unknown as WebSocket;
    },
  });
  return { client, sockets };
}

async function collect(events: AsyncIterable<StreamEvent>) { const list: StreamEvent[] = []; for await (const e of events) list.push(e); return list; }
afterEach(() => vi.restoreAllMocks());

describe("WebSocket speech", () => {
  it("measures creation-to-session, flush-to-audio and flush-to-done at message receipt", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") { now = 50; s.message(session); }
      if (message.type === "sendText") {
        s.message({ type: "responseCreated", response_id: "response-1" });
        now = 80; s.message(audio);
        now = 100; s.message(audio);
        now = 120; s.message(done);
      }
    });
    const events = await collect(client.streamTts(request));
    expect(events.map((e) => e.type)).toEqual(["audio", "audio", "summary"]);
    expect(events.at(-1)).toMatchObject({ connectMs: 50, ttfaMs: 30, totalMs: 70,
      audioSeconds: 0.02, bytes: 960, status: "completed", attempts: 1, sampleRate: 24000 });
    expect(events[0]).toMatchObject({ tMs: 30 });
    expect(sockets[0]?.sent[0]).toMatchObject({ type: "initializeConnection", api_key: "test-stream-key", output_format: "pcm_s16le" });
    expect(sockets[0]?.sent[1]).toEqual({ type: "sendText", text: request.text, flush: true });
    expect(sockets[0]?.readyState).toBe(WebSocket.CLOSED);
    expect(events.at(-1)).not.toHaveProperty("retryable");
  });

  it("retries an overloaded generation before any audio, then reports the successful attempt", async () => {
    const { client, sockets } = setup((message, s, attempt) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") {
        if (attempt === 1) s.message({ type: "error", fatal: false, error: { type: "overloaded", message: "Retry after 0 seconds" } });
        else { s.message(audio); s.message(done); }
      }
    });
    const events = await collect(client.streamTts(request));
    expect(sockets).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["audio", "summary"]);
    expect(events.at(-1)).toMatchObject({ attempts: 2, status: "completed", bytes: 480 });
  });

  it("never retries once audio has been delivered", async () => {
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") { s.message(audio); s.message({ type: "error", fatal: false, error: { type: "overloaded", message: "Busy" } }); }
    });
    const events = await collect(client.streamTts(request));
    expect(events.at(-1)).toMatchObject({ status: "failed", totalMs: null, attempts: 1, bytes: 480, error: { type: "overloaded" } });
    expect(sockets).toHaveLength(1);
  });

  it("cancels upstream before closing when the caller aborts", async () => {
    const controller = new AbortController();
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") s.message(audio);
    });
    const events: StreamEvent[] = [];
    for await (const event of client.streamTts({ ...request, signal: controller.signal })) {
      events.push(event);
      if (event.type === "audio") controller.abort();
    }
    expect(events.at(-1)).toMatchObject({ status: "cancelled", totalMs: null, error: { type: "aborted" } });
    expect(sockets[0]?.sent.at(-1)).toEqual({ type: "cancelResponse" });
  });

  it("cleans up if a consumer stops iterating early", async () => {
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") s.message(audio);
    });
    for await (const _event of client.streamTts(request)) break;
    expect(sockets[0]?.sent.at(-1)).toEqual({ type: "cancelResponse" });
    expect(sockets[0]?.readyState).toBe(WebSocket.CLOSED);
  });

  it("does not open a socket for an already cancelled caller", async () => {
    const { client, sockets } = setup(() => {});
    const controller = new AbortController(); controller.abort();
    const events = await collect(client.streamTts({ ...request, signal: controller.signal }));
    expect(sockets).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ status: "cancelled", connectMs: null, ttfaMs: null, totalMs: null });
  });

  it.each([4401, 4402, 4403, 4404])("does not retry terminal close code %s", async (code) => {
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") { s.readyState = WebSocket.CLOSED; s.emit("close", code, Buffer.alloc(0)); }
    });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ status: "failed", attempts: 1 });
    expect(sockets).toHaveLength(1);
  });

  it("times out a stalled response after partial audio without replaying it", async () => {
    const { client, sockets } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") s.message(audio);
    }, { responseTimeoutMs: 15 });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ status: "failed", error: { type: "timeout" } });
    expect(sockets).toHaveLength(1);
  });

  it("turns invalid messages into a final error summary", async () => {
    const { client } = setup((message, s) => {
      if (message.type === "initializeConnection") s.emit("message", Buffer.from("{bad json"));
    });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ status: "failed", error: { type: "invalid_response" } });
    expect(() => parseStreamMessage("null")).toThrow();
    expect(() => parseStreamMessage('{}')).toThrow("type");
  });

  it("refuses mismatched response IDs", async () => {
    const { client } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message(session);
      if (message.type === "sendText") {
        s.message({ type: "responseCreated", response_id: "other" }); s.message(audio);
      }
    });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ error: { type: "invalid_response", message: "Audio belongs to another response." } });
  });

  it("redacts provider error messages", async () => {
    const { client } = setup((message, s) => {
      if (message.type === "initializeConnection") s.message({ type: "error", fatal: true,
        error: { type: "authentication_error", message: "Bad key test-stream-key" } });
    });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ error: { message: "Bad key [redacted]" } });
  });

  it("caps connection-timeout retries at three attempts and leaves missing timings null", async () => {
    const { client, sockets } = setup(() => {}, { connectTimeoutMs: 10 });
    expect((await collect(client.streamTts(request))).at(-1)).toMatchObject({ status: "failed", attempts: 3,
      connectMs: null, ttfaMs: null, totalMs: null, error: { type: "timeout" } });
    expect(sockets).toHaveLength(3);
    expect(sockets.every((socket) => socket.readyState === WebSocket.CLOSED)).toBe(true);
  });

  it("wraps raw PCM in a valid WAV without changing samples", () => {
    const pcm = Buffer.from([0, 0, 255, 127, 0, 128]);
    const wav = pcmToWav(pcm, 16000);
    expect(wav.subarray(44)).toEqual(pcm);
    expect(inspectWav(wav)).toEqual({ sampleRate: 16000, dataBytes: 6, audioSeconds: 6 / 32000 });
    expect(() => pcmToWav(Buffer.alloc(1), 24000)).toThrow();
  });
});
