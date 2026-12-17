import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createDemoServer } from "../server/server.js";
import { mockOrders, orderMessage } from "../server/orders.js";
import { DEFAULT_VOICE } from "../src/client.js";
import type { StreamEvent } from "../src/client.js";
import { voice } from "./fixtures.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function start(stream: (signal?: AbortSignal) => AsyncGenerator<StreamEvent>) {
  const actualVoice = { ...voice, name: DEFAULT_VOICE };
  const streamTts = vi.fn(({ signal }: { signal?: AbortSignal }) => stream(signal));
  const client = { listVoices: vi.fn(async () => [actualVoice]), resolveVoice: vi.fn(async () => actualVoice), streamTts };
  const { server, sockets } = await createDemoServer(client);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sockets.close();
  });
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/api/speak`, streamTts };
}

async function exchange(url: string, message: unknown) {
  const socket = new WebSocket(url);
  const messages: { data: Buffer; binary: boolean }[] = [];
  socket.on("message", (data, binary) => messages.push({ data: data as Buffer, binary }));
  await once(socket, "open"); socket.send(JSON.stringify(message));
  await once(socket, "close");
  return messages;
}

describe("order demo integration", () => {
  it("builds a distinct Hinglish update for all five statuses and both payment types", () => {
    const orders = mockOrders(new Date("2026-12-17T00:00:00Z"));
    expect(new Set(orders.map((o) => o.status)).size).toBe(5);
    expect(orderMessage(orders[1]!)).toContain("Cash on delivery");
    expect(orderMessage(orders[0]!)).toContain("Payment prepaid");
    expect(orderMessage(orders[4]!)).toContain("refund process");
    expect(orderMessage(orders[4]!)).not.toContain("delivery ke liye");
  });

  it("serves orders and voices without credentials, and does not serve .env", async () => {
    const { http } = await start(async function* () {});
    const orders = await (await fetch(http + "/api/orders")).json();
    const voices = await (await fetch(http + "/api/voices")).json();
    expect(orders.data).toHaveLength(5);
    expect(voices.defaultVoice).toBe(DEFAULT_VOICE);
    expect(JSON.stringify({ orders, voices })).not.toContain("api_key");
    expect((await fetch(http + "/.env")).status).toBe(404);
  });

  it("relays sample-rate metadata before binary PCM and reports server timings", async () => {
    const { ws, streamTts } = await start(async function* () {
      yield { type: "audio", pcm: Buffer.from([0, 0, 1, 0]), tMs: 25, sampleRate: 16000 };
      yield { type: "summary", connectMs: 10, ttfaMs: 25, totalMs: 40, audioSeconds: 4 / 32000,
        bytes: 4, sampleRate: 16000, model: "kalpa-tts-1", voiceId: "voice", status: "completed", attempts: 1 };
    });
    const messages = await exchange(ws, { type: "speak", orderId: "ORD-48213", voice: DEFAULT_VOICE });
    expect(messages.map((m) => m.binary)).toEqual([false, false, true, false]);
    expect(JSON.parse(messages[1]!.data.toString())).toMatchObject({ type: "session", sampleRate: 16000 });
    expect(messages[2]!.data).toEqual(Buffer.from([0, 0, 1, 0]));
    expect(JSON.parse(messages[3]!.data.toString())).toMatchObject({ type: "summary", ttfaMs: 25 });
    expect(streamTts.mock.calls[0]?.[0]).toMatchObject({ text: expect.stringContaining("order confirm") });
  });

  it("aborts the upstream generator when the browser disconnects", async () => {
    let didAbort = false;
    const { ws } = await start(async function* (signal) {
      yield { type: "audio", pcm: Buffer.alloc(4), tMs: 1, sampleRate: 24000 };
      if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      didAbort = !!signal?.aborted;
    });
    const socket = new WebSocket(ws);
    await once(socket, "open");
    const pcm = new Promise<void>((resolve) => socket.on("message", (_data, binary) => { if (binary) resolve(); }));
    socket.send(JSON.stringify({ type: "speak", orderId: "ORD-48213", voice: DEFAULT_VOICE }));
    await pcm; socket.close(); await once(socket, "close");
    await vi.waitFor(() => expect(didAbort).toBe(true));
  });

  it("rejects invalid orders before invoking generation", async () => {
    const { ws, streamTts } = await start(async function* () {});
    const messages = await exchange(ws, { type: "speak", orderId: "unknown", voice: DEFAULT_VOICE });
    expect(JSON.parse(messages[0]!.data.toString())).toMatchObject({ type: "error" });
    expect(streamTts).not.toHaveBeenCalled();
  });

  it("keeps generations sequential across browser connections", async () => {
    const { ws, streamTts } = await start(async function* (signal) {
      yield { type: "audio", pcm: Buffer.alloc(4), tMs: 1, sampleRate: 24000 };
      if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    });
    const first = new WebSocket(ws); await once(first, "open");
    const pcm = new Promise<void>((resolve) => first.on("message", (_data, binary) => { if (binary) resolve(); }));
    const request = { type: "speak", orderId: "ORD-48213", voice: DEFAULT_VOICE };
    first.send(JSON.stringify(request)); await pcm;
    const messages = await exchange(ws, request);
    expect(JSON.parse(messages[0]!.data.toString())).toMatchObject({ type: "error", error: { type: "demo_busy" } });
    expect(streamTts).toHaveBeenCalledTimes(1);
    first.close(); await once(first, "close");
  });

  it("refuses cross-origin browser WebSocket connections", async () => {
    const { ws } = await start(async function* () {});
    const socket = new WebSocket(ws, { origin: "https://unrelated.example" });
    const [error] = await once(socket, "error");
    expect(error.message).toContain("403");
  });
});
