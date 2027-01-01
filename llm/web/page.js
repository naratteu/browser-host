// The page only shows and stores things. The server itself is server.js, in a worker.
import { MODELS, torrentOf } from "./models.js";

const $ = (id) => document.getElementById(id);
const random = (length) => Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => (b % 36).toString(36)).join("");

// The address, the key and the meter survive a reload, so a configured tool keeps working.
const STORE = "browser-llm";
const saved = {
  // Relays take names of at most 22 characters.
  name: `llm-${random(12)}`,
  apiKey: `sk-tab-${random(32)}`,
  identity: null,
  relay: null,
  share: false,
  meter: { requests: 0, input: 0, cached: 0, output: 0 },
  ...JSON.parse(localStorage.getItem(STORE) ?? "{}"),
};
const save = () => localStorage.setItem(STORE, JSON.stringify(saved));
save();

let worker = null;
let serving = null; // {model, contextSize, publicURL, temporary, loaded} from Start to Stop
let sharing = null; // the Share of the model being served, if the visitor chose to share

function log(text, bad = false) {
  const line = document.createElement("li");
  if (bad) line.className = "bad";
  line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  $("log").prepend(line);
  while ($("log").childElementCount > 200) $("log").lastElementChild.remove();
}

function showMeter() {
  for (const [name, value] of Object.entries(saved.meter)) $(name).textContent = value.toLocaleString();
}

const SNIPPETS = {
  curl: ({ base, key, model }) => `curl ${base}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${model}", "messages": [{"role": "user", "content": "Hello"}]}'`,
  opencode: ({ base, key, model, context }) => JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: `browser/${model}`,
    provider: {
      browser: {
        npm: "@ai-sdk/openai-compatible",
        name: "Browser tab",
        options: { baseURL: base, apiKey: key },
        models: { [model]: { name: model, tool_call: true, limit: { context, output: Math.min(4096, context / 4) } } },
      },
    },
  }, null, 2),
  python: ({ base, key, model }) => `from openai import OpenAI

client = OpenAI(base_url="${base}", api_key="${key}")
reply = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)`,
  env: ({ base, key, model }) => `export OPENAI_BASE_URL="${base}"
export OPENAI_API_KEY="${key}"
export OPENAI_MODEL="${model}"`,
};

function showConnection() {
  const ready = !!serving?.publicURL;
  $("connection").hidden = !ready;
  if (!ready) return;
  const base = `${serving.publicURL}/v1`;
  $("baseUrl").textContent = base;
  $("apiKey").textContent = saved.apiKey;
  $("modelId").textContent = serving.model.id;
  $("snippet").textContent = SNIPPETS[$("tool").value]({
    base, key: saved.apiKey, model: serving.model.id, context: serving.contextSize,
  });
}

function chosenModel() {
  const choice = $("model").value;
  if (choice === "link") return linked;
  if (choice === "file") {
    const files = [...$("customFile").files];
    return { ...modelNamed(files[0].name), files };
  }
  if (choice === "url") {
    const url = $("customUrl").value.trim();
    return { ...modelNamed(decodeURIComponent(new URL(url).pathname.split("/").pop())), url };
  }
  return { torrent: torrentOf(choice), ...MODELS.find(({ id }) => id === choice), listed: true };
}
// A listed model can also come from another place, and needs the same settings then.
function modelNamed(fileName) {
  const listed = MODELS.find(({ url }) => url.endsWith(`/${fileName}`));
  return { id: idOf(fileName), sampling: listed?.sampling, withoutThinking: listed?.withoutThinking };
}
const idOf = (fileName) => fileName.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, "").toLowerCase();

// The model in this page's own address: ?model= with a listed id, or with a magnet link.
function readLink() {
  const link = new URLSearchParams(location.search).get("model");
  if (!link?.startsWith("magnet:?")) return null;
  const magnet = new URLSearchParams(link.slice("magnet:?".length));
  const hash = /^urn:btih:([0-9a-f]{40})$/i.exec(magnet.get("xt"))?.[1].toLowerCase();
  const name = magnet.get("dn")?.split(/[\\/]/).pop();
  if (!hash || !/\.gguf$/i.test(name)) return null;
  return {
    id: idOf(name), name, torrent: link, web: magnet.get("ws"),
    // Only names it in the cache. The web address must not, or a link could put any file in its place.
    url: `https://shared.invalid/${hash}/${encodeURIComponent(name)}`,
  };
}
const linked = readLink();

// Two tabs on one address would keep pushing each other off the relay, so only the first tab
// that serves gets the saved address. The lock is released when this function's promise settles.
let releaseAddress = () => {};
const claimAddress = () => new Promise((claimed) => {
  navigator.locks.request(STORE, { ifAvailable: true }, (lock) => {
    claimed(!!lock);
    return lock && new Promise((resolve) => { releaseAddress = resolve; });
  });
});

const megabytes = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;

// Runs one step of sharing, and returns whether it worked. If not, the engine downloads the model itself.
async function share(step) {
  const started = serving;
  let current;
  try {
    const { Share } = await import("./share.js");
    if (serving !== started || !canShare()) return;
    current = sharing ??= new Share({ ...started.model, file: started.model.files?.[0] });
    await step(current);
    return true;
  } catch (error) {
    if (current && sharing !== current) return; // the visitor stopped it
    log(`sharing stopped: ${error.message}`, true);
    stopSharing({ discard: true });
  }
}

function stopSharing(options) {
  sharing?.stop(undefined, options);
  sharing = null;
  showSharing();
}

// Why a ticked tab is not sharing, or nothing while it is about to. Two tabs would write to the same files.
function notSharing() {
  if (!serving) return "Sharing starts when this tab serves.";
  if (serving.temporary) return "Not sharing: another tab of this page already serves.";
  if (serving.model.torrent === false || serving.model.files?.length > 1) return "Not sharing: only a model in one file can be shared.";
  return "";
}

function showSharing() {
  $("sharing").hidden = !$("share").checked;
  $("linkRow").hidden = !sharing?.magnet;
  if (!sharing) {
    $("sharing").textContent = notSharing();
    return;
  }
  const { visitors, traffic } = sharing;
  $("sharing").textContent = `Connected to ${visitors} other ${visitors === 1 ? "visitor" : "visitors"}, `
    + `${megabytes(traffic.fromVisitors)} received from visitors, ${megabytes(traffic.sent)} sent to them`;
  if (sharing.magnet) $("link").textContent = `${location.origin}${location.pathname}?model=${encodeURIComponent(serving.model.listed ? serving.model.id : sharing.magnet)}`;
}
setInterval(showSharing, 1000);

const downloadShared = () => share(async (current) => {
  $("status").textContent = "Looking for visitors who have the model…";
  if (!await current.download(EVENTS.progress)) return;
  const { fromVisitors, fromWeb } = current.traffic;
  log(`model downloaded: ${megabytes(fromVisitors)} from other visitors, ${megabytes(fromWeb)} from ${current.torrent.startsWith("magnet:") ? "the web" : "Hugging Face"}`);
});

const seedShared = () => share(async (current) => {
  await current.seed();
  log("passing the model on to other visitors");
});

const canShare = () => $("share").checked && !notSharing();

async function start() {
  let model = chosenModel();
  const contextSize = Number($("context").value);
  const current = serving = { model, contextSize, publicURL: null };
  $("start").disabled = true;
  $("stop").hidden = false;
  $("progress").value = 0;
  $("progress").hidden = false;
  $("status").textContent = "Loading the model…";

  const ownsAddress = await claimAddress();
  if (serving !== current) return releaseAddress(); // stopped in the meantime
  serving.temporary = !ownsAddress;
  if (!ownsAddress) log("another tab uses the saved address, so this one gets a temporary address");

  const isLink = model === linked;
  if (isLink && !model.web && serving.temporary) return stop("Close the other tab of this page first.");
  const shared = canShare() && model.torrent && await downloadShared();
  if (serving !== current) return;
  if (isLink && !shared) {
    if (!model.web) return stop("Nobody is sharing this model right now. The tab it came from must be open.");
    model = serving.model = { id: model.id, url: model.web }; // like any other file on the web
  }

  worker = new Worker("server.js", { type: "module" });
  worker.onmessage = ({ data }) => EVENTS[data.type](data);
  worker.onerror = (event) => EVENTS.failed({ message: event.message || "the worker could not start" });
  worker.postMessage({
    model: { id: model.id, url: model.url, files: model.files, sampling: model.sampling, withoutThinking: model.withoutThinking, contextSize },
    apiKey: saved.apiKey,
    relay: {
      requested: new URLSearchParams(location.search).getAll("relay"),
      lastRelay: saved.relay,
      name: ownsAddress ? saved.name : `llm-${random(12)}`,
      identity: (ownsAddress && saved.identity) || undefined,
    },
  });
}

function stop(message = "Stopped.") {
  worker?.terminate();
  releaseAddress();
  worker = serving = null;
  stopSharing();
  $("start").disabled = false;
  $("stop").hidden = $("progress").hidden = $("try").hidden = true;
  $("status").textContent = message;
  showConnection();
}

const EVENTS = {
  log: ({ text, bad }) => log(text, bad),
  progress({ loaded, total }) {
    $("progress").value = total ? loaded / total : 0;
    $("status").textContent = loaded < total
      ? `Downloading the model: ${(loaded / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB`
      : "Loading the model into the GPU…";
  },
  loaded({ gpu }) {
    $("progress").hidden = true;
    $("status").textContent = "Model loaded. Waiting for a public address…";
    log(gpu ? `model loaded on the GPU: ${gpu}` : "model loaded without WebGPU, so it will be slow", !gpu);
    serving.loaded = true;
    if (canShare()) seedShared();
  },
  published({ publicURL, identity, relay }) {
    if (!serving.temporary) {
      Object.assign(saved, { identity, relay });
      save();
    }
    serving.publicURL = new URL(publicURL).origin; // without the default :443
    showConnection();
    log(`public address: ${serving.publicURL}`);
  },
  ready() {
    $("status").textContent = "Serving. Keep this tab open.";
    $("try").hidden = false;
  },
  request({ messages, tools, stream }) {
    saved.meter.requests++;
    save();
    showMeter();
    log(`request: ${messages} messages, ${tools} tools${stream ? ", streaming" : ""}`);
  },
  usage({ usage, timings }) {
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    saved.meter.input += usage.prompt_tokens;
    saved.meter.cached += cached;
    saved.meter.output += usage.completion_tokens;
    save();
    showMeter();
    const speed = timings ? `, read ${timings.prompt_per_second.toFixed(0)}/s, wrote ${timings.predicted_per_second.toFixed(0)}/s` : "";
    log(`done: ${usage.prompt_tokens} in (${cached} cached), ${usage.completion_tokens} out${speed}`);
  },
  failed({ message }) {
    log(message, true);
    stop(`Failed: ${message}`);
  },
};

for (const { id, label } of MODELS) $("model").add(new Option(label, id));
$("model").add(new Option("A GGUF file on this computer…", "file"));
$("model").add(new Option("A GGUF file on the web…", "url"));
if (linked) $("model").add(new Option(`${linked.name}, from the link`, "link"), 0);
$("model").onchange = () => {
  const choice = $("model").value;
  for (const [name, input] of [["file", "customFile"], ["url", "customUrl"]]) {
    $(input).parentElement.hidden = choice !== name;
    $(input).required = choice === name;
  }
  $("linkNote").hidden = choice !== "link";
  // Without a web address in the link, other visitors are the only source.
  $("share").disabled = choice === "link" && !linked.web;
  $("visitorsOnly").hidden = !$("share").disabled;
  $("share").checked = $("share").disabled || saved.share;
  showSharing();
};
$("share").onchange = () => {
  saved.share = $("share").checked;
  save();
  if (!saved.share) stopSharing({ discard: true });
  else if (serving?.loaded && canShare()) seedShared();
  showSharing();
};
$("setup").onsubmit = (event) => { event.preventDefault(); start(); };
$("stop").onclick = () => stop();
$("tool").onchange = showConnection;
$("newKey").onclick = () => {
  saved.apiKey = `sk-tab-${random(32)}`;
  save();
  worker?.postMessage({ apiKey: saved.apiKey });
  showConnection();
};
for (const button of document.querySelectorAll("[data-copy]")) {
  button.onclick = async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent);
    const text = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = text; }, 1200);
  };
}
$("try").onsubmit = async (event) => {
  event.preventDefault();
  const reply = $("reply");
  reply.className = "";
  reply.textContent = "…";
  try {
    const response = await fetch($("baseUrl").textContent + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${saved.apiKey}` },
      body: JSON.stringify({ model: serving.model.id, stream: true, messages: [{ role: "user", content: $("prompt").value }] }),
    });
    if (!response.ok) throw new Error((await response.json()).error.message);
    let text = "", buffered = "";
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffered + part).split("\n");
      buffered = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: {")) continue;
        const chunk = JSON.parse(line.slice(6));
        if (chunk.error) throw new Error(chunk.error.message);
        text += chunk.choices?.[0]?.delta?.content ?? "";
        reply.textContent = text || "…";
      }
    }
  } catch (error) {
    reply.className = "bad";
    reply.textContent = error.message;
  }
};
addEventListener("beforeunload", (event) => { if (serving) event.preventDefault(); });
showMeter();
$("model").value = linked ? "link" : new URLSearchParams(location.search).get("model") ?? MODELS[0].id;
if (!$("model").value) $("model").value = MODELS[0].id;
$("model").onchange();
