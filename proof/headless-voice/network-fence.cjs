"use strict";

// A development transport fixture, not a security boundary for arbitrary code.
// Never provide real credentials or a privileged runner to contributor code.
const dns = require("node:dns");
const net = require("node:net");
const { syncBuiltinESMExports } = require("node:module");
const loopback = "127.0.0.1";
const fixtureOrigin = process.env.REPLAY_FIXTURE_ORIGIN;
const fixture = new URL(fixtureOrigin);
if (fixture.hostname !== loopback || fixture.protocol !== "http:")
  throw new Error("non-loopback fixture origin");
const allowedPorts = new Set([
  Number(fixture.port),
  Number(process.env.REPLAY_GATEWAY_PORT),
  Number(process.env.REPLAY_VOICE_PORT),
]);
const noEgress = (destination) =>
  Object.assign(new Error("voice-replay blocked non-fixture egress: " + destination), {
    code: "EREPLAY_EGRESS",
  });
const isLocal = (host) =>
  host === loopback || host === "localhost" || host === "::1" || host === "[::1]";
const isCarrier = (host) => host === "api.twilio.com";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const opts = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
  const host = typeof opts.host === "string" ? opts.host : "localhost";
  if (opts.path || !isLocal(host) || !allowedPorts.has(Number(opts.port))) throw noEgress(host);
  return connect.apply(this, args);
};

// Older guarded-fetch versions resolve even a mocked carrier request. Give them
// a synthetic public DNS answer, but never permit a connection to that IP.
function answer(host) {
  if (isLocal(host)) return { address: loopback, family: 4 };
  if (isCarrier(host)) return { address: "93.184.215.14", family: 4 };
  throw noEgress(host);
}
function lookup(host, options, cb) {
  if (typeof options === "function") [options, cb] = [{}, options];
  queueMicrotask(() => {
    let value;
    try {
      value = answer(host);
    } catch (error) {
      cb(error);
      return;
    }
    if (options?.all) cb(null, [value]);
    else cb(null, value.address, value.family);
  });
}
dns.lookup = lookup;
dns.promises.lookup = async (host, options) => (options?.all ? [answer(host)] : answer(host));
syncBuiltinESMExports();

const fetchNative = globalThis.fetch;
const fetchFixture = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const { dispatcher: _ignored, ...opts } = init ?? {};
  if (
    isCarrier(url.hostname) &&
    url.origin === "https://api.twilio.com" &&
    url.pathname.startsWith("/2010-04-01/Accounts/")
  ) {
    return fetchNative(fixtureOrigin + "/fixture/twilio" + url.pathname + url.search, {
      ...opts,
      redirect: "error",
    });
  }
  if (!isLocal(url.hostname) || !allowedPorts.has(Number(url.port)))
    return Promise.reject(noEgress(url.origin));
  return fetchNative(input, { ...opts, redirect: "error" });
};
// Honor OpenClaw's existing mocked-fetch seam rather than disabling URL policy.
fetchFixture.mock = {};
fetchFixture._isMockFunction = true;
globalThis.fetch = fetchFixture;
