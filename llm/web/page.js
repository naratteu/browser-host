// The page only shows and stores things. The server itself is server.js, in a worker.
const HF = "https://huggingface.co";
const MODELS = [
  { id: "qwen3.5-2b", label: "Qwen3.5 2B (1.3 GB), balanced", url: `${HF}/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf` },
  { id: "minicpm5-2b", label: "MiniCPM5 2B (1.6 GB), careful but slow", url: `${HF}/openbmb/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf` },
  { id: "gemma-4-e2b", label: "Gemma 4 E2B (2.6 GB), for chat", url: `${HF}/unsloth/gemma-4-E2B-it-qat-GGUF/resolve/main/gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf` },
  { id: "lfm3-1.7b", label: "LFM3 1.7B (1.1 GB), smallest", url: `${HF}/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf` },
  { id: "qwen3.5-4b", label: "Qwen3.5 4B (2.7 GB), for a strong GPU", url: `${HF}/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf` },
];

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
  meter: { requests: 0, input: 0, cached: 0, output: 0 },
  ...JSON.parse(localStorage.getItem(STORE) ?? "{}"),
};
const save = () => localStorage.setItem(STORE, JSON.stringify(saved));
save();

let worker = null;
let serving = null; // {model, contextSize, publicURL} while the worker runs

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
  const listed = MODELS.find(({ id }) => id === $("model").value);
  if (listed) return listed;
  const url = $("customUrl").value.trim();
  const file = decodeURIComponent(new URL(url).pathname.split("/").pop());
  return { id: file.replace(/\.gguf$/i, "").toLowerCase(), url };
}

// Two tabs on one address would keep pushing each other off the relay, so only the first tab
// that serves gets the saved address. The lock is released when this function's promise settles.
let releaseAddress = () => {};
const claimAddress = () => new Promise((claimed) => {
  navigator.locks.request(STORE, { ifAvailable: true }, (lock) => {
    claimed(!!lock);
    return lock && new Promise((resolve) => { releaseAddress = resolve; });
  });
});

async function start() {
  const model = chosenModel();
  const contextSize = Number($("context").value);
  serving = { model, contextSize, publicURL: null };
  $("start").disabled = true;
  $("stop").hidden = false;
  $("progress").hidden = false;
  $("status").textContent = "Loading the model…";

  const ownsAddress = await claimAddress();
  if (!serving) return releaseAddress(); // stopped in the meantime
  serving.temporary = !ownsAddress;
  if (!ownsAddress) log("another tab uses the saved address, so this one gets a temporary address");

  worker = new Worker("server.js", { type: "module" });
  worker.onmessage = ({ data }) => EVENTS[data.type](data);
  worker.onerror = (event) => EVENTS.failed({ message: event.message || "the worker could not start" });
  worker.postMessage({
    model: { id: model.id, url: model.url, contextSize },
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
$("model").add(new Option("Another GGUF file…", "custom"));
$("model").onchange = () => {
  $("custom").hidden = $("model").value !== "custom";
  $("customUrl").required = !$("custom").hidden;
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
