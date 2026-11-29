import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { accountSid, authToken, host, providerKey, send, sid } from "./transport.mjs";

const json = (res, data, status = 200) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
const accountPath = "/fixture/twilio/2010-04-01/Accounts/" + accountSid + "/Calls";

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    assert(bytes <= 1 << 20, "fixture request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

export async function openFixtures(WebSocketServer, audio) {
  const facts = {
    stt: [],
    sttAttempts: 0,
    rejectedStt: 0,
    realtime: [],
    tts: [],
    model: [],
    twilio: [],
    errors: [],
  };
  const control = { rejectStt: false, failGreeting: false, emptyModel: false };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  const providerSockets = new Set();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://fixture.invalid").pathname;
    try {
      if (path.startsWith(accountPath)) {
        assert.equal(
          req.headers.authorization,
          "Basic " + Buffer.from(accountSid + ":" + authToken).toString("base64"),
        );
        if (path === accountPath + ".json" && req.method === "POST") {
          const form = new URLSearchParams(await readBody(req));
          const callSid = sid("CA");
          facts.twilio.push({
            kind: "create",
            callSid,
            url: form.get("Url"),
            statusUrl: form.get("StatusCallback"),
            to: form.get("To"),
            from: form.get("From"),
          });
          return json(res, { sid: callSid, status: "queued" }, 201);
        }
        const callSid = /^\/([A-Z]{2}[a-f0-9]{32})\.json$/.exec(
          path.slice(accountPath.length),
        )?.[1];
        assert(callSid, "unexpected fixture Twilio REST path");
        if (req.method === "GET") return json(res, { sid: callSid, status: "in-progress" });
        const form = new URLSearchParams(await readBody(req));
        assert.equal(req.method, "POST");
        const status = form.get("Status");
        facts.twilio.push({
          kind: status === "completed" ? "complete" : "unexpected-update",
          callSid,
        });
        return json(res, { sid: callSid, status: status ?? "in-progress" });
      }
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, "Bearer " + providerKey);
      const request = JSON.parse(await readBody(req));
      if (path === "/speech/v1/audio/speech") {
        assert.equal(request.response_format, "pcm", "native telephony PCM request");
        assert.equal(request.model, "gpt-4o-mini-tts");
        assert(typeof request.input === "string" && request.input.length > 0);
        const failed = control.failGreeting && facts.tts.length === 0;
        facts.tts.push({ text: request.input, voice: request.voice, status: failed ? 500 : 200 });
        if (failed) return json(res, { error: { message: "scripted initial TTS failure" } }, 500);
        return res.writeHead(200, { "content-type": "application/octet-stream" }).end(audio.ttsPcm);
      }
      if (path === "/chat/v1/chat/completions") {
        assert.equal(request.model, "voice-proof");
        assert(Array.isArray(request.messages), "expected model messages");
        const user = request.messages.filter((message) => message.role === "user");
        assert(user.length > 0, "no user message submitted to the local model");
        const text = control.emptyModel ? "" : "Simulated reply " + (facts.model.length + 1) + ".";
        facts.model.push({ prompt: JSON.stringify(user), text });
        const common = {
          id: "chatcmpl-proof-" + facts.model.length,
          created: 1700000000,
          model: "voice-proof",
        };
        const usage = {
          prompt_tokens: 10,
          completion_tokens: text ? 4 : 0,
          total_tokens: text ? 14 : 10,
        };
        if (!request.stream)
          return json(res, {
            ...common,
            object: "chat.completion",
            usage,
            choices: [
              { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
            ],
          });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        for (const [delta, stop] of [
          [{ role: "assistant", content: text }, null],
          [{}, "stop"],
        ]) {
          res.write(
            "data: " +
              JSON.stringify({
                ...common,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: stop }],
                ...(stop ? { usage } : {}),
              }) +
              "\n\n",
          );
        }
        return res.end("data: [DONE]\n\n");
      }
      throw new Error("unexpected local provider path: " + path);
    } catch (error) {
      facts.errors.push(error.message);
      json(res, { error: "invalid fixture request" }, 400);
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://fixture.invalid");
    const stt = url.pathname === "/listen";
    const reject = (status) =>
      socket.end("HTTP/1.1 " + status + "\nConnection: close\nContent-Length: 0\n\n");
    if (stt) {
      ++facts.sttAttempts;
      if (control.rejectStt) {
        ++facts.rejectedStt;
        return reject("503 Service Unavailable");
      }
    }
    try {
      if (stt) {
        assert.equal(req.headers.authorization, "Token " + providerKey);
        assert.equal(url.searchParams.get("encoding"), "mulaw");
        assert.equal(url.searchParams.get("sample_rate"), "8000");
      } else {
        assert.equal(url.pathname, "/v1/realtime");
        assert.equal(req.headers.authorization, "Bearer " + providerKey);
      }
    } catch (error) {
      facts.errors.push(error.message);
      return reject("400 Bad Request");
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      providerSockets.add(ws);
      ws.on("error", () => {});
      const leg = { ws, audio: [], messages: [], closed: false };
      ws.on("close", () => {
        leg.closed = true;
        providerSockets.delete(ws);
      });
      (stt ? facts.stt : facts.realtime).push(leg);
      if (!stt) send(ws, { type: "session.created", session: { id: "sess-proof" } });
      ws.on("message", (raw, isBinary) => {
        try {
          if (stt && isBinary) return leg.audio.push(raw);
          const event = JSON.parse(raw.toString());
          if (!stt && event.type === "input_audio_buffer.append") {
            assert(typeof event.audio === "string" && event.audio.length > 0);
            return leg.audio.push(Buffer.from(event.audio, "base64"));
          }
          leg.messages.push(event);
          if (!stt && event.type === "session.update") {
            send(ws, { type: "session.updated", session: { id: "sess-proof", ...event.session } });
          }
        } catch (error) {
          facts.errors.push(error.message);
        }
      });
    });
  });
  server.listen(0, host);
  await once(server, "listening");
  const port = server.address().port;
  return {
    port,
    http: "http://" + host + ":" + port,
    ws: "ws://" + host + ":" + port,
    facts,
    control,
    close: () => {
      for (const ws of providerSockets) ws.terminate();
      wss.close();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
