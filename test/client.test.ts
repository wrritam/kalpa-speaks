import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KalpaApiError, KalpaClient } from "../src/client.js";
import { limits, synthesisResponse, voice, wavFixture } from "./fixtures.js";

const apiKey = "test-key-never-a-real-secret";
const request = { voice: "Arjun", text: "Aapka order aa gaya." };

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  return { fetch, client: new KalpaClient({ apiKey, fetch }) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Kalpa HTTP client", () => {
  it("authenticates catalog requests, filters by model, and retains full limits", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ data: [voice] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "kalpa-tts-1" }] }))
      .mockResolvedValueOnce(Response.json({ limits: { ...limits, future_limit: 7 } }));
    expect(await client.listVoices()).toEqual([voice]);
    expect(await client.listModels()).toEqual([{ id: "kalpa-tts-1" }]);
    expect((await client.getInfo()).limits).toEqual({ ...limits, future_limit: 7 });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.kalpalabs.ai/v1/voices?model=kalpa-tts-1",
      "https://api.kalpalabs.ai/v1/models", "https://api.kalpalabs.ai/v1/info",
    ]);
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${apiKey}` });
  });

  it("resolves voice names and returns exact WAV bytes and measured duration", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ data: [voice] }))
      .mockResolvedValueOnce(Response.json(synthesisResponse()));
    const result = await client.tts({ ...request, voice: " arjun ", sampleRate: 24000 });
    expect(result.wav).toEqual(wavFixture());
    expect(result).toMatchObject({ voice, model: "kalpa-tts-1", sampleRate: 24000,
      audioSeconds: 0.01, attempts: 1, status: "completed", requestId: "test-request" });
    expect(result.totalMs).toBeGreaterThanOrEqual(0);
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe(`https://api.kalpalabs.ai/v1/tts/${voice.id}`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ text: request.text, model: "kalpa-tts-1", output_format: "wav", sample_rate: 24000 });
    expect(init?.body).not.toContain(apiKey);
  });

  it("lists available names and never generates if the requested voice is missing", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ data: [{ ...voice, name: "Kiara" }] }));
    await expect(client.tts(request)).rejects.toThrow('Available voices: Kiara');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["", "   ", "x".repeat(8001)])("rejects invalid text before network access (%#)", async (text) => {
    const { client, fetch } = setup();
    await expect(client.tts({ ...request, text })).rejects.toThrow("1–8000");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("respects Retry-After seconds and measures only the successful POST attempt", async () => {
    vi.useFakeTimers();
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ data: [voice] }))
      .mockResolvedValueOnce(Response.json({ error: { type: "overloaded", message: "Busy" } }, { status: 503, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(Response.json(synthesisResponse()));
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(100)
      .mockReturnValueOnce(200).mockReturnValueOnce(1000)
      .mockReturnValueOnce(3000).mockReturnValueOnce(3025);
    const pending = client.tts(request);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ attempts: 2, totalMs: 25 });
  });

  it("respects Retry-After HTTP dates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response("Busy", { status: 429, headers: { "retry-after": "Thu, 17 Dec 2026 12:00:03 GMT" } }))
      .mockResolvedValueOnce(Response.json({ limits }));
    const pending = client.getInfo();
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).limits).toEqual(limits);
  });

  it("stops at three attempts with backoff if Retry-After is missing or invalid", async () => {
    vi.useFakeTimers();
    const { client, fetch } = setup();
    fetch.mockImplementation(async () => Response.json({ error: { type: "overloaded", message: "Busy" } }, { status: 503, headers: { "retry-after": "invalid" } }));
    const outcome = client.getInfo().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ type: "overloaded", status: 503, attempts: 3 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([401, 402, 403, 404, 422])("does not retry HTTP %s", async (status) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ error: { type: "api_error", message: "Fix the request", request_id: "error-id" } }, { status }));
    await expect(client.getInfo()).rejects.toMatchObject({ status, type: "api_error", requestId: "error-id", attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("redacts keys from remote error messages", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json({ error: { type: "authentication_error", message: `Bad key ${apiKey}` } }, { status: 401 }));
    await expect(client.getInfo()).rejects.toThrow("Bad key [redacted]");
  });

  it("aborts a stalled request and reports a timeout", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }));
    const client = new KalpaClient({ apiKey, fetch, timeoutMs: 20 });
    await expect(client.getInfo()).rejects.toMatchObject({ type: "timeout", attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports network failures without retrying generation", async () => {
    const { client, fetch } = setup();
    fetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(client.getInfo()).rejects.toMatchObject({ type: "network_error", attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["invalid base64!", Buffer.from("not WAV bytes").toString("base64")])(
    "rejects malformed audio instead of saving a fake WAV (%#)", async (data_b64) => {
      const { client, fetch } = setup();
      const body = synthesisResponse();
      body.audio.data_b64 = data_b64;
      fetch.mockResolvedValueOnce(Response.json({ data: [voice] })).mockResolvedValueOnce(Response.json(body));
      await expect(client.tts(request)).rejects.toBeInstanceOf(KalpaApiError);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("rejects a sample-rate mismatch", async () => {
    const { client, fetch } = setup();
    const body = synthesisResponse();
    body.audio.sample_rate = 48000;
    fetch.mockResolvedValueOnce(Response.json({ data: [voice] })).mockResolvedValueOnce(Response.json(body));
    await expect(client.tts(request)).rejects.toThrow("sample rates disagree");
  });
});
