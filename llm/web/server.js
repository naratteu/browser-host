// The whole server: the model and the Portal connector, in one worker.
//
// It is a worker because browsers slow down the timers of a page in a background tab, and this
// one is meant to be left alone while other programs use it. Worker timers are not slowed down.
import "./wasm_exec.js";
import { Wllama, LoggerWithoutDebug } from "./wllama/index.min.js";
import { createApi } from "./api.js";

const REGISTRY_URL = "https://raw.githubusercontent.com/gosuda/portal-tunnel/main/registry.json";
const READY_TIMEOUT_MS = 30000;

const tell = (type, detail = {}) => postMessage({ type, ...detail });
const log = (text, bad = false) => tell("log", { text, bad });

let engine = null;
let apiKey = null;

async function loadModel({ url, files, contextSize }) {
  const wllama = new Wllama({ default: new URL("./wllama/wllama.wasm", import.meta.url).href }, { logger: LoggerWithoutDebug });
  const settings = {
    n_ctx: contextSize,
    // Agents send small side requests, such as naming the conversation, next to the main one.
    n_parallel: 2,
    progressCallback: ({ loaded, total }) => tell("progress", { loaded, total }),
  };
  await (files ? wllama.loadModel(files, settings) : wllama.loadModelFromUrl(url, settings));
  engine = wllama;
  // The engine asks for the default adapter too, so this is the GPU it runs on.
  const adapter = await navigator.gpu?.requestAdapter();
  tell("loaded", { gpu: adapter && ([adapter.info.vendor, adapter.info.architecture].join(" ").trim() || "unknown") });
}

async function get(url, ms) {
  const response = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function relays({ requested, lastRelay }) {
  if (requested.length) return requested;
  let listed = [];
  try {
    listed = (await (await get(REGISTRY_URL, 5000)).json()).relays;
  } catch {
    log("could not read the relay registry", true);
  }
  const trimmed = listed.map((relay) => relay.replace(/\/+$/, ""));
  // The address depends on the relay, so the previous one comes first.
  return [...new Set([lastRelay, ...trimmed].filter(Boolean))];
}

async function publish({ relay, handler }) {
  const go = new Go();
  const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL("./portal.wasm", import.meta.url)), go.importObject);
  go.run(instance);

  for (const url of await relays(relay)) {
    try {
      // A browser cannot read the certificate chain off a TLS handshake, so the relay must serve it.
      await get(`${url}/sdk/certificate-chain`, 5000);
      const { publicURL, identity } = await portalExpose({
        relay: url,
        name: relay.name,
        identity: relay.identity,
        timeoutMs: READY_TIMEOUT_MS,
        fetch: handler,
      });
      tell("published", { publicURL, identity, relay: url });
      return;
    } catch (error) {
      log(`${url}: ${error.message}`, true);
    }
  }
  throw new Error("no relay could host this tab");
}

// Loads the model again after the engine crashed. Until then requests get a 503.
async function restart(model, reason) {
  if (!engine) return; // several requests can fail at once
  const crashed = engine;
  engine = null;
  log(`the engine stopped (${reason.trim()}), so the model is loaded again`, true);
  try {
    await crashed.exit().catch(() => {});
    await loadModel(model);
    tell("ready");
  } catch (error) {
    tell("failed", { message: error?.message ?? String(error) });
  }
}

// The first message starts the server. A later one only replaces the API key.
onmessage = async ({ data: options }) => {
  apiKey = options.apiKey;
  if (!options.model) return;
  const handler = createApi({
    apiKey: () => apiKey,
    modelId: options.model.id,
    sampling: options.model.sampling,
    withoutThinking: options.model.withoutThinking,
    engine: () => engine,
    onRequest: (body) => tell("request", { messages: body.messages.length, tools: body.tools?.length ?? 0, stream: !!body.stream }),
    onUsage: (usage, timings) => tell("usage", { usage, timings }),
    onCrash: (reason) => restart(options.model, reason),
    onLoop: () => log("the model kept repeating itself, so the answer was ended", true),
  });
  try {
    await Promise.all([loadModel(options.model), publish({ relay: options.relay, handler })]);
    tell("ready");
  } catch (error) {
    tell("failed", { message: error?.message ?? String(error) });
  }
};
