import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export const host = "127.0.0.1";
export const publicOrigin = "https://voice-replay.invalid";
export const webhookPath = "/voice/webhook";
export const accountSid = "AC" + "0".repeat(32);
export const authToken = "proof-twilio-token-not-a-secret";
export const providerKey = "proof-provider-key-not-a-secret";
export const mainNumber = "+15550001001";
export const routedNumber = "+15550001002";
export const callerNumber = "+15550001003";
export const sid = (kind) => kind + randomBytes(16).toString("hex");
export const send = (ws, event) => ws.send(JSON.stringify(event));

export async function until(check, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

function muLaw(sample) {
  const sign = sample < 0 ? 0x80 : 0;
  const biased = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = Math.floor(Math.log2(biased)) - 7;
  return ~(sign | (exponent << 4) | ((biased >> (exponent + 3)) & 15)) & 255;
}

export function loadClip(wav) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(4) + 8, wav.length, "WAV RIFF extent");
  let fmt, pcm;
  for (let off = 12; off + 8 <= wav.length;) {
    const n = wav.readUInt32LE(off + 4);
    assert(off + 8 + n <= wav.length, "truncated WAV chunk");
    const chunk = wav.subarray(off + 8, off + 8 + n);
    const id = wav.toString("ascii", off, off + 4);
    if (id === "fmt ") fmt = chunk;
    if (id === "data") pcm = chunk;
    off += 8 + n + (n & 1);
  }
  assert(fmt && fmt.length >= 16 && pcm && pcm.length % 2 === 0, "PCM WAV chunks");
  assert.deepEqual(
    [fmt.readUInt16LE(0), fmt.readUInt16LE(2), fmt.readUInt32LE(4), fmt.readUInt16LE(14)],
    [1, 1, 24000, 16],
    "expected mono 24 kHz PCM16 fixture",
  );
  const samples = Math.floor(pcm.length / 6);
  const clip = Buffer.alloc(Math.ceil(samples / 160) * 160, 0xff);
  let firstSpeech = -1;
  for (let i = 0; i < samples; i++) {
    const offset = i * 6;
    const sample = Math.round(
      (pcm.readInt16LE(offset) + pcm.readInt16LE(offset + 2) + pcm.readInt16LE(offset + 4)) / 3,
    );
    clip[i] = muLaw(sample);
    if (firstSpeech < 0 && Math.abs(sample) > 1000) firstSpeech = i;
  }
  assert(
    firstSpeech >= 0 && clip.length > 1600 && clip.length < 32000,
    "bounded non-silent fixture",
  );
  const speechOffset = Math.floor(firstSpeech / 160) * 160;
  return {
    clip,
    speechPrefixBytes: speechOffset + 640,
    ttsPcm: pcm.subarray(speechOffset * 6, speechOffset * 6 + 0.24 * 48000),
    replyAudio: clip.subarray(speechOffset, speechOffset + 12 * 160),
  };
}

export function callFields(callSid, extra = {}) {
  return {
    AccountSid: accountSid,
    CallSid: callSid,
    CallStatus: "ringing",
    Direction: "inbound",
    From: callerNumber,
    To: mainNumber,
    ...extra,
  };
}

export function signedForm(publicUrl, fields) {
  const url = new URL(publicUrl);
  assert.equal(url.origin, publicOrigin, "fixture may sign only its configured public origin");
  const body = new URLSearchParams(fields);
  const sorted = Object.keys(fields)
    .sort()
    .map((k) => k + fields[k])
    .join("");
  const signature = createHmac("sha1", authToken)
    .update(url.href + sorted)
    .digest("base64");
  return { body, headers: { "x-twilio-signature": signature } };
}

export async function webhook(localOrigin, publicUrl, fields) {
  const url = new URL(publicUrl);
  assert.equal(url.pathname, webhookPath, "not the voice webhook path");
  const res = await fetch(localOrigin + url.pathname + url.search, {
    method: "POST",
    ...signedForm(publicUrl, fields),
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  const xml = await res.text();
  assert.equal(res.status, 200, "signed Twilio webhook: " + xml.slice(0, 200));
  assert.match(xml, /<Response[ >]/, "expected TwiML");
  return xml;
}

const unescapeXml = (s) =>
  s
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

export function parseStream(xml, voicePort) {
  assert.match(
    xml,
    /<Connect>/,
    "TwiML does not connect: " + xml.replace(/<Parameter[^>]+>/g, "<Parameter redacted/>"),
  );
  const match = /<Stream\b[^>]*\burl="([^"]+)"/.exec(xml);
  assert(match, "TwiML did not include a Stream URL");
  const url = new URL(unescapeXml(match[1]));
  assert.equal(url.origin, "wss://voice-replay.invalid", "unexpected public stream origin");
  assert.match(
    url.pathname,
    /^\/voice\/stream(?:\/realtime\/[0-9a-f-]+)?$/i,
    "unexpected stream path",
  );
  const parameter = /<Parameter\s+name="token"\s+value="([^"]+)"/.exec(xml)?.[1];
  const token = parameter ? unescapeXml(parameter) : url.searchParams.get("token");
  assert(token || url.pathname.includes("/realtime/"), "missing stream authentication token");
  url.searchParams.delete("token");
  return { url: "ws://" + host + ":" + voicePort + url.pathname + url.search, token };
}

export async function connectCaller(WebSocket, voicePort, callSid, xml, sockets) {
  const { url, token } = parseStream(xml, voicePort);
  const ws = new WebSocket(url, { handshakeTimeout: 7000, maxPayload: 1 << 20 });
  sockets.add(ws);
  const streamSid = sid("MZ");
  const call = { ws, callSid, streamSid, audio: [], marks: [], clears: 0, closed: null };
  let sequence = 0,
    frame = 0,
    playoutUntil = 0;
  const event = (payload) =>
    send(ws, { sequenceNumber: String(++sequence), streamSid, ...payload });
  ws.on("error", (error) => {
    call.error = error.message;
  });
  ws.on("close", (code, reason) => {
    call.closed = { code, reason: reason.toString() };
    sockets.delete(ws);
  });
  ws.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      assert.equal(message.streamSid, streamSid);
      if (message.event === "media") {
        const audio = Buffer.from(message.media.payload, "base64");
        assert(audio.length > 0);
        call.audio.push(audio);
        playoutUntil = Math.max(Date.now(), playoutUntil) + audio.length / 8;
      } else if (message.event === "mark") {
        assert(message.mark.name);
        // An acknowledgement means the preceding μ-law bytes have played, not
        // merely arrived on the socket. A provider delta may arrive in a burst.
        void delay(Math.max(0, playoutUntil - Date.now())).then(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          call.marks.push(message.mark.name);
          event({ event: "mark", mark: { name: message.mark.name } });
        });
      } else if (message.event === "clear") {
        ++call.clears;
        playoutUntil = Date.now();
      }
    } catch (error) {
      call.error = error.message;
      ws.terminate();
    }
  });
  await once(ws, "open", { signal: AbortSignal.timeout(8000) });
  send(ws, { event: "connected", protocol: "Call", version: "1.0.0" });
  event({
    event: "start",
    start: {
      accountSid,
      streamSid,
      callSid,
      tracks: ["inbound"],
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      customParameters: token ? { token } : {},
    },
  });
  call.feed = async (bytes) => {
    assert.equal(bytes.length % 160, 0);
    for (let off = 0; off < bytes.length; off += 160) {
      assert.equal(
        ws.readyState,
        WebSocket.OPEN,
        call.error ?? "Twilio stream not open while feeding WAV",
      );
      const timestamp = frame * 20;
      event({
        event: "media",
        media: {
          track: "inbound",
          chunk: String(++frame),
          timestamp: String(timestamp),
          payload: bytes.subarray(off, off + 160).toString("base64"),
        },
      });
      await delay(20);
    }
  };
  call.stop = () => {
    if (ws.readyState === WebSocket.OPEN) {
      event({ event: "stop", stop: { accountSid, callSid } });
      ws.close(1000, "fixture completed");
    }
  };
  return call;
}
