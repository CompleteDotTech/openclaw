import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  accountSid,
  authToken,
  host,
  mainNumber,
  providerKey,
  publicOrigin,
  routedNumber,
  until,
  webhookPath,
} from "./transport.mjs";

export const texts = {
  main: "Replay main line greeting.",
  routed: "Replay routed line greeting.",
  outbound: "Replay outbound opening greeting.",
  question: "Replay consult: what did the pharmacy say?",
};
export const idleMs = 4200;
const gatewayToken = "proof-gateway-token-not-a-secret";
const preload = fileURLToPath(new URL("./network-fence.cjs", import.meta.url));

async function freePort() {
  const s = createServer();
  s.listen(0, host);
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

export async function openGateway(root, fixture, scratch, { pr, voice } = {}) {
  const voicePort = await freePort();
  let gatewayPort = await freePort();
  while (gatewayPort === voicePort) gatewayPort = await freePort();
  const dir = await mkdtemp(join(scratch, "gateway-"));
  const home = join(dir, "home");
  const state = join(dir, "state");
  const workspace = join(dir, "agent");
  const configPath = join(dir, "openclaw.json");
  const launcher = join(root, "openclaw.mjs");
  const isRealtime = ["205514", "206873", "206761"].includes(pr);
  const hasModel = ["206844", "206873"].includes(pr);
  const plugins = ["voice-call", "openai", ...(!isRealtime ? ["deepgram"] : [])];
  const responseModel = "replay/voice-proof";
  const realtimeProvider = {
    provider: "openai",
    providers: {
      openai: {
        apiKey: providerKey,
        model: "gpt-realtime",
        baseUrl: fixture.ws + "/v1/realtime",
        ...(voice !== undefined ? { voice } : {}),
      },
    },
  };
  const voiceCall = {
    provider: "twilio",
    twilio: { accountSid, authToken },
    fromNumber: mainNumber,
    serve: { bind: host, port: voicePort, path: webhookPath },
    publicUrl: publicOrigin + webhookPath,
    inboundPolicy: "open",
    inboundGreeting: texts.main,
    sessionScope: "per-call",
    maxConcurrentCalls: 3,
    maxDurationSeconds: 240,
    ...(hasModel ? { responseModel } : {}),
    ...(isRealtime
      ? {
          realtime: {
            enabled: true,
            ...realtimeProvider,
            ...(pr === "205514" ? { idleCheckIn: true, idleHangupMs: idleMs } : {}),
          },
        }
      : {
          streaming: {
            enabled: true,
            provider: "deepgram",
            providers: {
              deepgram: {
                baseUrl: fixture.ws,
                apiKey: providerKey,
                encoding: "mulaw",
                sampleRate: 8000,
              },
            },
          },
          tts: {
            provider: "openai",
            providers: {
              openai: {
                apiKey: providerKey,
                baseUrl: fixture.http + "/speech/v1",
                model: "gpt-4o-mini-tts",
                voice: "coral",
              },
            },
          },
          ...(pr === "206833"
            ? {
                numbers: {
                  [routedNumber]: {
                    inboundGreeting: texts.routed,
                    tts: { providers: { openai: { voice: "alloy" } } },
                  },
                },
              }
            : {}),
        }),
  };
  const config = {
    gateway: {
      mode: "local",
      bind: "loopback",
      port: gatewayPort,
      auth: { mode: "token", token: gatewayToken },
      controlUi: { enabled: false },
    },
    update: { checkOnStart: false },
    ...(isRealtime ? { talk: { realtime: realtimeProvider } } : {}),
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        ...(hasModel ? { model: { primary: responseModel } } : {}),
      },
    },
    plugins: {
      allow: plugins,
      slots: { memory: "none" },
      entries: {
        ...Object.fromEntries(plugins.map((id) => [id, { enabled: true }])),
        "voice-call": { enabled: true, config: voiceCall },
      },
    },
    ...(hasModel
      ? {
          models: {
            mode: "merge",
            providers: {
              replay: {
                baseUrl: fixture.http + "/chat/v1",
                apiKey: providerKey,
                api: "openai-completions",
                models: [{ id: "voice-proof", name: "Loopback proof model" }],
              },
            },
          },
        }
      : {}),
  };
  const env = {
    // No inherited secrets, proxy settings, Node flags, launch context, or credentials.
    ...Object.fromEntries(
      ["PATH", "TMPDIR", "TMP", "TEMP"]
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
    LANG: "C.UTF-8",
    CI: "true",
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_GATEWAY_TOKEN: gatewayToken,
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    REPLAY_FIXTURE_ORIGIN: fixture.http,
    REPLAY_GATEWAY_PORT: String(gatewayPort),
    REPLAY_VOICE_PORT: String(voicePort),
  };
  const children = [];
  const start = (...args) => {
    const proc = spawn(process.execPath, ["--require", preload, launcher, ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cmd = { proc, log: "", exit: null };
    const collect = (chunk) => {
      cmd.log = (cmd.log + chunk.toString()).slice(-100_000);
    };
    proc.stdout.on("data", collect);
    proc.stderr.on("data", collect);
    cmd.done = new Promise((resolve) => {
      proc.on("error", (error) => {
        collect(error.message);
        resolve((cmd.exit = { error: error.message }));
      });
      proc.on("close", (code, signal) => {
        resolve((cmd.exit = { code, signal }));
      });
    });
    children.push(cmd);
    return cmd;
  };
  const cleanup = async () => {
    for (const { proc, exit } of children) if (!exit) proc.kill("SIGTERM");
    await Promise.race([
      Promise.all(children.map(({ done }) => done)),
      delay(3000, undefined, { ref: false }),
    ]);
    for (const { proc, exit } of children) if (!exit) proc.kill("SIGKILL");
    await Promise.all(children.map(({ done }) => done));
    await rm(dir, { recursive: true, force: true });
  };
  let gateway;
  try {
    await access(launcher);
    await Promise.all(
      [home, state, workspace].map((p) => mkdir(p, { recursive: true, mode: 0o700 })),
    );
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    gateway = start("gateway", "run", "--port", String(gatewayPort));
    const voiceHttp = "http://" + host + ":" + voicePort;
    await until(
      async () => {
        if (gateway.exit)
          throw new Error(
            "Gateway exited before Voice Call was ready: " + gateway.log.slice(-4000),
          );
        try {
          const res = await fetch(voiceHttp + webhookPath, { signal: AbortSignal.timeout(800) });
          await res.body?.cancel();
          return res.status === 405 || res.status === 403 || res.status === 400;
        } catch {
          return false;
        }
      },
      "Voice Call webhook listening",
      50_000,
    );
    return {
      voicePort,
      voiceHttp,
      log: () => gateway.log,
      cleanup,
      rpc: async (method, params) => {
        const cmd = start(
          "gateway",
          "call",
          method,
          "--params",
          JSON.stringify(params),
          "--json",
          "--timeout",
          "12000",
        );
        await until(() => cmd.exit, "Gateway RPC " + method, 18_000);
        assert.equal(cmd.exit.code, 0, method + ": " + cmd.log.slice(-4000));
        return cmd.log;
      },
    };
  } catch (error) {
    await cleanup();
    throw new Error(
      error.message + (gateway ? "\nGateway log:\n" + gateway.log.slice(-6000) : ""),
      { cause: error },
    );
  }
}
