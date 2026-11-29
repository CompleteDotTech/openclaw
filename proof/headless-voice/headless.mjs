import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openFixtures } from "./fixtures.mjs";
import { idleMs, openGateway, texts } from "./gateway.mjs";
import {
  callFields,
  callerNumber,
  connectCaller,
  loadClip,
  publicOrigin,
  routedNumber,
  send,
  sid,
  until,
  webhook,
  webhookPath,
} from "./transport.mjs";

const pr = process.env.PR;
const names = {
  206493: "terminal-stt",
  206832: "busy-second-caller",
  206833: "route-tts-voice",
  206844: "failed-outbound-greeting",
  206873: "empty-consult",
  205514: "realtime-idle-check-in",
  206761: "openai-realtime-voice-warning",
};
assert(names[pr], "Set PR to a supported scenario ID");
assert(
  !process.env.LIVE || process.env.LIVE === "false",
  "This driver runs only in the secretless offline lane",
);
assert(
  process.argv[2] && process.env.PROOF_RESULTS_DIR,
  "argv[2] and PROOF_RESULTS_DIR are required",
);
const root = resolve(process.argv[2]);
const results = resolve(process.env.PROOF_RESULTS_DIR);
const scripted = JSON.parse(process.env.PROOF_CHECKOUTS ?? "{}").scripted;
assert(
  typeof scripted === "string" && scripted,
  "PROOF_CHECKOUTS.scripted must be the pinned scripted WAV source checkout",
);
const clipFile = join(scripted, "ui/src/e2e/fixtures/scripted-dictation/check.wav");
const wav = await readFile(clipFile);
const wavSha = createHash("sha256").update(wav).digest("hex");
assert.equal(
  wavSha,
  "58a0f75f53a982be5ca31a7fb9bd42661e9b76c33128f4d792146dca192611db",
  "which scripted WAV is under test",
);
const audio = loadClip(wav);
const { WebSocket, WebSocketServer } = createRequire(join(root, "package.json"))("ws");
const scratch = join(results, ".scratch");
await mkdir(scratch, { recursive: true, mode: 0o700 });
const proof = {
  case: names[pr],
  pr,
  status: "running",
  step: "setup",
  checks: [],
  audio: { sha256: wavSha, codec: "PCMU", sampleRateHz: 8000, bytes: audio.clip.length },
  detail:
    "Local simulated carrier and provider wire behavior; not live ASR, speech synthesis, or carrier evidence.",
};
const pass = (check, detail) => {
  proof.checks.push({ check, detail });
  console.log(check + ": " + JSON.stringify(detail));
};
const at = (step) => {
  proof.step = step;
  console.log("Step: " + step);
};
const publicUrl = publicOrigin + webhookPath;

async function withGateway(action, options = {}) {
  const fixture = await openFixtures(WebSocketServer, audio);
  const sockets = new Set();
  const { facts } = fixture;
  let gateway;
  try {
    Object.assign(fixture.control, options.control);
    gateway = await openGateway(root, fixture, scratch, { pr, voice: options.voice });
    const wait = (check, label, ms = 12_000) =>
      until(
        () => {
          assert.deepEqual(facts.errors, [], "provider fixture rejected a wire request");
          return check();
        },
        label,
        ms,
      );
    const post = (fields, url = publicUrl) => webhook(gateway.voiceHttp, url, fields);
    const connect = (callSid, xml) =>
      connectCaller(WebSocket, gateway.voicePort, callSid, xml, sockets);
    const inbound = async (to) => {
      const id = sid("CA");
      return connect(id, await post(callFields(id, to ? { To: to } : {})));
    };
    const complete = async (call, fields, url = publicUrl + "?type=status") => {
      call.stop();
      await post(callFields(call.callSid, { ...fields, CallStatus: "completed" }), url);
      await wait(() => call.closed, "caller transport closes after stop/completed");
    };
    const feed = async (call, leg, bytes = audio.clip) => {
      const start = Buffer.concat(leg.audio).length;
      await call.feed(bytes);
      await wait(
        () => Buffer.concat(leg.audio).length >= start + bytes.length,
        "provider receives scripted audio",
      );
      const received = Buffer.concat(leg.audio).subarray(start, start + bytes.length);
      assert(received.equals(bytes), "provider audio does not match scripted μ-law bytes");
    };
    const completeObserved = (call) =>
      facts.twilio.some((entry) => entry.kind === "complete" && entry.callSid === call.callSid);
    const carrierHangup = (call) =>
      wait(
        () => completeObserved(call),
        "Gateway requests carrier completion for the same call",
        12_000,
      );
    await action({
      fixture,
      facts,
      gateway,
      wait,
      post,
      connect,
      inbound,
      complete,
      feed,
      carrierHangup,
      completeObserved,
    });
    assert.deepEqual(facts.errors, []);
  } catch (error) {
    proof.fixture = {
      sttAttempts: facts.sttAttempts,
      rejectedStt: facts.rejectedStt,
      stt: facts.stt.map((leg) => leg.audio.length),
      realtime: facts.realtime.map((leg) => ({
        audioFrames: leg.audio.length,
        events: leg.messages.map(({ type }) => type).slice(-15),
      })),
      tts: facts.tts,
      modelCalls: facts.model.length,
      carrier: facts.twilio.map(({ kind }) => kind),
      errors: facts.errors,
    };
    if (gateway) proof.gatewayLogTail = redact(gateway.log()).split("\n").slice(-36).join("\n");
    throw error;
  } finally {
    for (const ws of sockets) ws.terminate();
    await gateway?.cleanup();
    await fixture.close();
  }
}

function redact(log) {
  return log
    .replace(/(\/voice\/stream\/realtime\/)[a-f\d-]{16,}/gi, "$1[fixture-token]")
    .replace(/(token=)[\w-]+/gi, "$1[fixture-token]");
}

const playback = async (ctx, call, label, checkpoint = { audio: 0, marks: 0 }) => {
  await ctx.wait(
    () => call.audio.length > checkpoint.audio && call.marks.length > checkpoint.marks,
    label,
  );
  const bytes = Buffer.concat(call.audio.slice(checkpoint.audio));
  assert(
    bytes.some((v) => (v & 0x7f) < 0x60),
    "outbound Twilio media is only silence",
  );
  return { audio: call.audio.length, marks: call.marks.length };
};
const stt = (ctx, index = 0) =>
  ctx.wait(() => ctx.facts.stt[index], "Deepgram loopback leg " + index);
const realtime = async (ctx, index = 0) => {
  const leg = await ctx.wait(() => ctx.facts.realtime[index], "OpenAI loopback realtime leg");
  const config = await ctx.wait(
    () => leg.messages.find((event) => event.type === "session.update")?.session,
    "outgoing OpenAI session.update",
  );
  assert.equal(config.model ?? "gpt-realtime", "gpt-realtime");
  assert.equal(
    config.audio?.input?.format?.type ?? config.input_audio_format,
    config.audio ? "audio/pcmu" : "g711_ulaw",
  );
  return { leg, config };
};

async function terminalStt(ctx) {
  at("healthy STT then recoverable disconnect");
  const call = await ctx.inbound();
  let leg = await stt(ctx);
  await playback(ctx, call, "initial greeting playback before inducing STT fault");
  await ctx.feed(call, leg);
  leg.ws.terminate();
  leg = await stt(ctx, 1);
  await ctx.feed(call, leg);
  assert.equal(call.closed, null, "recoverable STT dropout ended the call");
  assert(!ctx.completeObserved(call));
  pass("recovered STT after one dropout", { matchedBytesAfterReconnect: audio.clip.length });
  at("active STT connection loses all reconnect attempts");
  ctx.fixture.control.rejectStt = true;
  leg.ws.terminate();
  await ctx.wait(() => ctx.facts.rejectedStt >= 2, "rejected Deepgram reconnect attempts", 35_000);
  await ctx.wait(
    () => /Deepgram realtime transcription reconnect limit reached/i.test(ctx.gateway.log()),
    "terminal transcription error logged",
    65_000,
  );
  pass("terminal STT failure induced", { rejectedAttempts: ctx.facts.rejectedStt });
  const closed = await ctx.wait(
    () => call.closed,
    "Gateway closes the active Twilio stream on terminal STT",
    9000,
  );
  assert.deepEqual(closed, { code: 1011, reason: "STT session failed" });
  await ctx.carrierHangup(call); // No fake completed callback; finalization is Gateway-initiated.
  pass("terminal STT closes stream and completes call", closed);
}

async function secondCaller(ctx) {
  at("first live stream, overlapping caller, second successful stream");
  const callA = await ctx.inbound();
  const legA = await stt(ctx);
  await playback(ctx, callA, "caller A playback");
  await ctx.feed(callA, legA);
  const callB = sid("CA");
  const xml = await ctx.post(callFields(callB));
  await ctx.feed(callA, legA, audio.clip.subarray(0, audio.speechPrefixBytes));
  assert.equal(callA.closed, null, "overlap disturbed A");
  await ctx.complete(callA);
  const callC = await ctx.inbound();
  const legC = await stt(ctx, 1);
  await playback(ctx, callC, "caller C playback");
  await ctx.feed(callC, legC);
  await ctx.complete(callC);
  pass("first and subsequent callers stream after overlap", {
    matchedClipBytesEach: audio.clip.length,
    extraCallerABytesAfterOverlap: audio.speechPrefixBytes,
  });
  at("overlapping caller must be rejected busy, not held in queue");
  assert.match(xml, /<Reject\s+reason="busy"\s*\/>/, "caller B TwiML: " + xml);
  assert.doesNotMatch(xml, /<Enqueue\b|<Connect\b|<Stream\b/);
  pass("overlap returns terminal busy TwiML", { reject: "busy" });
}

async function routeVoice(ctx) {
  at("number-scoped TTS compared with global control");
  for (const [index, to] of [routedNumber, undefined].entries()) {
    const call = await ctx.inbound(to);
    await playback(ctx, call, "greeting must be played on its own Twilio stream");
    await ctx.feed(call, await stt(ctx, index));
    await ctx.complete(call);
  }
  const observed = ctx.facts.tts;
  pass("both actual streaming syntheses observed", observed);
  assert.deepEqual(observed, [
    { text: texts.routed, voice: "alloy", status: 200 },
    { text: texts.main, voice: "coral", status: 200 },
  ]);
}

async function outboundGreeting(ctx) {
  at("outbound call via Gateway RPC and local carrier REST");
  await ctx.gateway.rpc("voicecall.initiate", {
    to: callerNumber,
    mode: "conversation",
    message: texts.outbound,
  });
  const creation = await ctx.wait(
    () => ctx.facts.twilio.find((item) => item.kind === "create"),
    "outbound provider create request",
  );
  const fields = {
    Direction: "outbound-api",
    CallStatus: "in-progress",
    From: creation.from,
    To: creation.to,
  };
  const call = await ctx.connect(
    creation.callSid,
    await ctx.post(callFields(creation.callSid, fields), creation.url),
  );
  const leg = await stt(ctx);
  const greeting = await ctx.wait(() => ctx.facts.tts[0], "outbound greeting TTS was attempted");
  assert.deepEqual(greeting, { text: texts.outbound, voice: "coral", status: 500 });
  await ctx.wait(
    () => /Telephony TTS failed|scripted initial TTS failure/i.test(ctx.gateway.log()),
    "Gateway reacts to simulated greeting failure",
  );
  pass("genuine outbound streaming greeting TTS failure", greeting);
  let checkpoint = { audio: 0, marks: 0 };
  for (let i = 1; i <= 3; i++) {
    at("outbound reply after failed greeting, turn " + i);
    const transcript = "Replay caller turn " + i + ": speech transcription check okay.";
    await ctx.feed(call, leg);
    send(leg.ws, {
      type: "Results",
      is_final: true,
      speech_final: true,
      channel: { alternatives: [{ transcript }] },
    });
    const response = await ctx.wait(
      () => ctx.facts.model.find((item) => item.prompt.includes(transcript)),
      "agent model receives this turn after greeting error",
      24_000,
    );
    await ctx.wait(
      () => ctx.facts.tts.find((entry) => entry.text === response.text && entry.status === 200),
      "reply text reaches streaming TTS",
    );
    checkpoint = await playback(ctx, call, "reply playback after greeting error", checkpoint);
    pass("outbound later turn answered", { turn: i, reply: response.text, ...checkpoint });
  }
  assert.equal(ctx.facts.model.length, 3);
  await ctx.complete(call, fields, creation.statusUrl);
}

async function voiceWarning(ctx, requested, effective) {
  at("OpenAI GA bridge requested/effective voice " + requested + "/" + effective);
  const call = await ctx.inbound();
  const { leg, config } = await realtime(ctx);
  await ctx.feed(call, leg);
  const voice = config.audio?.output?.voice ?? config.voice;
  assert.equal(voice, effective, "effective provider wire voice");
  await ctx.complete(call);
  const warning = 'OpenAI Realtime voice: unsupported voice "nova"; using "alloy" instead.';
  const count = ctx.gateway.log().split(warning).length - 1;
  pass("recorded outgoing OpenAI session voice", {
    requested,
    effective: voice,
    warningCount: count,
  });
  assert.equal(
    count,
    requested === "nova" ? 1 : 0,
    "operator requested/effective voice warning count",
  );
  if (requested !== "nova")
    assert.doesNotMatch(ctx.gateway.log(), /OpenAI Realtime voice: unsupported voice/);
}

async function consult(ctx, expected) {
  at("realtime tool invokes actual local agent consult");
  const call = await ctx.inbound();
  const { leg, config } = await realtime(ctx);
  assert(
    config.tools?.some((tool) => tool.name === "openclaw_agent_consult"),
    "consult tool advertised on this real call",
  );
  await finishRealtimeOpening(ctx, call, leg);
  await ctx.feed(call, leg);
  send(leg.ws, {
    type: "input_audio_buffer.speech_started",
    item_id: "caller-consult-proof",
    audio_start_ms: 0,
  });
  send(leg.ws, {
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "caller-consult-proof",
    transcript: texts.question,
  });
  const callId = "proof-consult-tool-1";
  const output = {
    type: "function_call",
    status: "completed",
    id: "item-proof-consult-1",
    call_id: callId,
    name: "openclaw_agent_consult",
    arguments: JSON.stringify({ question: texts.question }),
  };
  send(leg.ws, {
    type: "response.created",
    response: { id: "resp-proof-consult-1", status: "in_progress" },
  });
  send(leg.ws, {
    type: "response.done",
    response: { id: "resp-proof-consult-1", status: "completed", output: [output] },
  });
  const result = await ctx.wait(
    () =>
      leg.messages
        .filter(
          (event) =>
            event.type === "conversation.item.create" &&
            event.item?.type === "function_call_output" &&
            event.item.call_id === callId,
        )
        .map((event) => JSON.parse(event.item.output))
        .find((entry) => entry.status !== "working"),
    "Gateway returns final consult result on the same realtime tool call",
    55_000,
  );
  pass("consult model invocation and actual realtime tool result", {
    modelCalls: ctx.facts.model.length,
    result,
  });
  assert(
    ctx.facts.model.length >= 1 &&
      ctx.facts.model.every((entry) => entry.prompt.includes(texts.question)),
    "real consult did not reach the local model with this question",
  );
  assert.deepEqual(result, { text: expected });
  await ctx.complete(call);
}

function emitRealtimeAudio(leg, number) {
  const responseId = "resp-proof-playback-" + number;
  send(leg.ws, { type: "response.created", response: { id: responseId, status: "in_progress" } });
  send(leg.ws, {
    type: "response.output_audio.delta",
    response_id: responseId,
    item_id: "item-proof-" + number,
    delta: audio.replyAudio.toString("base64"),
  });
  send(leg.ws, {
    type: "response.done",
    response: { id: responseId, status: "completed", output: [] },
  });
}

async function finishRealtimeOpening(ctx, call, leg) {
  await ctx.wait(
    () => leg.messages.some(({ type }) => type === "response.create"),
    "realtime opening response requested",
  );
  emitRealtimeAudio(leg, 0);
  const checkpoint = await playback(
    ctx,
    call,
    "realtime opening drains through the Twilio playback mark",
  );
  // The application also has a local playout clock. Let it retire the opening
  // before starting caller audio; otherwise its designed greeting gate drops it.
  await delay(300);
  return checkpoint;
}

async function realtimeIdle(ctx, speakDuringGoodbye) {
  at(
    speakDuringGoodbye
      ? "idle goodbye interrupted by caller speech"
      : "idle check-in and hangup after continued silence",
  );
  const call = await ctx.inbound();
  const { leg } = await realtime(ctx);
  const opening = await finishRealtimeOpening(ctx, call, leg);
  const lines = (fragment) =>
    leg.messages.filter(
      (event) =>
        event.type === "conversation.item.create" &&
        event.item?.content?.some((item) => item.text?.includes(fragment)),
    );
  const checkIn = "Line: Hello? Are you still there?";
  const goodbye = "Line: Looks like we got disconnected.";
  const checkCreate = () => leg.messages.filter(({ type }) => type === "response.create").length;
  const afterOpening = checkCreate();
  await ctx.wait(
    () => lines(checkIn).length === 1 && checkCreate() > afterOpening,
    "first silence generates a real check-in request",
    idleMs + 5000,
  );
  assert.equal(lines(goodbye).length, 0);
  assert.equal(call.closed, null);
  emitRealtimeAudio(leg, 1);
  const first = await playback(ctx, call, "check-in audio traverses Twilio", opening);
  const afterCheck = checkCreate();
  await ctx.wait(
    () => lines(goodbye).length === 1 && checkCreate() > afterCheck,
    "continued silence generates a real goodbye request",
    idleMs + 8000,
  );
  assert.equal(call.closed, null);
  const start = Date.now();
  emitRealtimeAudio(leg, 2);
  await playback(ctx, call, "goodbye audio traverses Twilio", first);
  if (!speakDuringGoodbye) {
    const closed = await ctx.wait(
      () => call.closed,
      "silence control hangs up after goodbye playback",
      10_000,
    );
    assert(Date.now() - start >= 2900, "call closed without the goodbye reply pause");
    assert.deepEqual(closed, { code: 1000, reason: "Speech inactivity" });
    await ctx.carrierHangup(call);
    pass("silence check-in, goodbye playback, reply pause, and hangup", closed);
    return;
  }
  const prefix = audio.speechPrefixBytes;
  await ctx.feed(call, leg, audio.clip.subarray(0, prefix));
  assert(
    Date.now() - start < 2500,
    "fixture did not inject speech before the goodbye pause expired",
  );
  send(leg.ws, {
    type: "input_audio_buffer.speech_started",
    item_id: "caller-voice-proof",
    audio_start_ms: 0,
  });
  await ctx.feed(call, leg, audio.clip.subarray(prefix));
  await delay(Math.max(0, 3650 - (Date.now() - start)));
  assert.equal(call.closed, null, "speech did not cancel goodbye hangup");
  assert(!ctx.completeObserved(call), "speech did not cancel carrier completion");
  await ctx.wait(
    () => lines(checkIn).length >= 2,
    "new silence re-arms check-in after speech",
    idleMs + 5000,
  );
  pass("speech keeps active call beyond goodbye deadline and re-arms check-in", {
    matchedCallerAudioBytes: audio.clip.length,
  });
  await ctx.complete(call);
}

try {
  if (pr === "206493") await withGateway(terminalStt);
  if (pr === "206832") await withGateway(secondCaller);
  if (pr === "206833") await withGateway(routeVoice);
  if (pr === "206844") await withGateway(outboundGreeting, { control: { failGreeting: true } });
  if (pr === "206873") {
    await withGateway((ctx) => consult(ctx, "Simulated reply 1."));
    await withGateway((ctx) => consult(ctx, "I couldn't find an answer to that."), {
      control: { emptyModel: true },
    });
  }
  if (pr === "206761") {
    await withGateway((ctx) => voiceWarning(ctx, "marin", "marin"), { voice: "marin" });
    await withGateway((ctx) => voiceWarning(ctx, "nova", "alloy"), { voice: "nova" });
  }
  if (pr === "205514") {
    await withGateway((ctx) => realtimeIdle(ctx, false));
    await withGateway((ctx) => realtimeIdle(ctx, true));
  }
  proof.status = "passed";
  proof.step = "complete";
} catch (error) {
  proof.status = "failed";
  proof.error = redact(error.stack ?? error.message);
  console.error(proof.error);
  if (proof.gatewayLogTail) console.error(proof.gatewayLogTail);
  process.exitCode = 1;
} finally {
  await writeFile(join(results, "headless-" + pr + ".json"), JSON.stringify(proof, null, 2) + "\n");
}
