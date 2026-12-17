import { createServer } from "node:http";
import { resolve } from "node:path";
import express from "express";
import WebSocket, { WebSocketServer } from "ws";
import { DEFAULT_MODEL, DEFAULT_VOICE, KalpaClient } from "../src/client.js";
import { getApiKey } from "../src/env.js";
import { isMain, printError } from "../src/cli.js";
import { mockOrders, orderMessage } from "./orders.js";

type DemoClient = Pick<KalpaClient, "listVoices" | "resolveVoice" | "streamTts">;

export async function createDemoServer(client: DemoClient) {
  const voices = await client.listVoices(DEFAULT_MODEL);
  await client.resolveVoice(DEFAULT_VOICE, DEFAULT_MODEL);
  const orders = mockOrders();
  const app = express();
  app.disable("x-powered-by");
  app.use((_request, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.get("/api/orders", (_request, response) => response.json({ data: orders.map((order) => ({ ...order, message: orderMessage(order) })) }));
  app.get("/api/voices", (_request, response) => response.json({ data: voices, defaultVoice: DEFAULT_VOICE }));
  app.use(express.static(resolve("web")));
  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let busy = false;

  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    if (request.url !== "/api/speak" || origin && origin !== `http://${request.headers.host}`) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request));
  });

  sockets.on("connection", (socket) => {
    const abort = new AbortController();
    let started = false;
    const idle = setTimeout(() => socket.close(1008, "Send a speak request within 10 seconds."), 10_000);
    const send = (value: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
    const error = (type: string, message: string) => { send({ type: "error", error: { type, message } }); socket.close(); };
    socket.on("close", () => { clearTimeout(idle); abort.abort(); });
    socket.on("error", () => abort.abort());
    socket.on("message", (raw, isBinary) => {
      if (started) { abort.abort(); error("invalid_request", "Only one utterance is allowed per connection."); return; }
      started = true;
      clearTimeout(idle);
      void (async () => {
        let ownsSlot = false;
        try {
          if (isBinary) throw new Error("Send a JSON speak request.");
          const message = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (!message || message.type !== "speak" || typeof message.orderId !== "string" || typeof message.voice !== "string") {
            throw new Error("Expected {type: speak, orderId, voice, text?}.");
          }
          const order = orders.find((o) => o.id === message.orderId);
          if (!order) throw new Error("Choose a valid mock order.");
          if (!voices.some((v) => v.name === message.voice)) throw new Error("Choose a voice from the current catalog.");
          const text = message.text === undefined ? orderMessage(order) : message.text;
          if (typeof text !== "string" || !text.trim() || Array.from(text).length > 8000) throw new Error("Text must contain 1–8000 characters.");
          if (busy) { error("demo_busy", "Another update is speaking. Try again when it finishes."); return; }
          busy = true; ownsSlot = true;
          send({ type: "text", text });
          let sentSession = false;
          for await (const event of client.streamTts({ voice: message.voice, text, signal: abort.signal })) {
            if (socket.readyState !== WebSocket.OPEN) { abort.abort(); break; }
            if (event.type === "audio") {
              if (socket.bufferedAmount > 2 * 1024 * 1024) {
                abort.abort(); error("slow_listener", "The browser cannot receive audio quickly enough. Try again."); break;
              }
              if (!sentSession) { send({ type: "session", sampleRate: event.sampleRate, channels: 1 }); sentSession = true; }
              socket.send(event.pcm, { binary: true });
            } else {
              send(event);
              socket.close();
            }
          }
        } catch (caught) {
          let message = caught instanceof Error ? caught.message : "Could not speak this update.";
          const key = process.env.KALPA_API_KEY?.trim();
          if (key) message = message.replaceAll(key, "[redacted]");
          error("generation_error", message);
        } finally {
          if (ownsSlot) busy = false;
          clearTimeout(idle);
          if (socket.readyState === WebSocket.OPEN) socket.close();
        }
      })();
    });
  });
  return { server, sockets };
}

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535.");
  const client = new KalpaClient({ apiKey: getApiKey() });
  const { server, sockets } = await createDemoServer(client);
  server.on("error", printError);
  server.listen(port, "127.0.0.1", () => console.log(`Kalpa order demo: http://127.0.0.1:${port}`));
  const shutdown = () => {
    for (const socket of sockets.clients) socket.close(1001, "Server shutting down");
    server.close(); sockets.close();
    const force = setTimeout(() => { for (const socket of sockets.clients) socket.terminate(); }, 1000);
    force.unref();
  };
  process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
}
if (isMain(import.meta.url)) main().catch(printError);
