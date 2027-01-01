// The OpenAI-compatible API, as a function from Request to Response.
//
// wllama runs llama.cpp's own server code, so request and response bodies are already in
// OpenAI's format and pass through as they are. What is added here is what sits around them:
// routes, the API key, server-sent events, error shapes and the usage meter.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
// How long a streaming request may take to fail with a proper HTTP status. After this the
// 200 goes out, because clients and proxies give up on a connection that stays silent.
const FIRST_CHUNK_MS = 5000;
const KEEP_ALIVE_MS = 10000;

const json = (body, status = 200) => Response.json(body, { status, headers: CORS });
const failure = (status, message, type = "invalid_request_error", code = null) =>
  json({ error: { message, type, param: null, code } }, status);

function sameKey(given, expected) {
  let difference = given.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) difference |= (given.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  return difference === 0;
}

function engineFailure(error, onCrash) {
  const message = error?.message ?? String(error);
  // WebAssembly cannot go on after these, so every later request would fail too.
  if (/\(ABORT\)|out of bounds|unreachable/.test(message)) onCrash?.(message);
  return /context|exceed/i.test(message)
    ? { status: 400, message, type: "invalid_request_error", code: "context_length_exceeded" }
    : { status: 500, message, type: "server_error", code: null };
}

// A small model can get stuck repeating itself, and would go on until the context is full. This
// says whether the end of the text is one piece (up to 400 characters) over and over.
const LOOP_LENGTH = 1000;
const LOOP_REPEATS = 6;
export function isLooping(text) {
  const end = text.slice(-LOOP_REPEATS * 400 - 400).replace(/^\s*\d+[.)]/gm, "#"); // numbered lists loop too
  for (let unit = 1; unit <= 400; unit++) {
    const needed = Math.max(LOOP_LENGTH, unit * LOOP_REPEATS) - unit;
    let same = 0;
    while (same < needed && same + unit < end.length && end.at(-1 - same) === end.at(-1 - same - unit)) same++;
    if (same === needed) return true;
  }
  return false;
}

// Joins streamed chunks into the response a request without "stream" gets.
function joinChunks(chunks) {
  const { id, created, system_fingerprint } = chunks[0];
  const message = { role: "assistant", content: null };
  const response = { id, object: "chat.completion", created, system_fingerprint, choices: [{ index: 0, message, finish_reason: null }] };
  for (const { choices, usage, timings } of chunks) {
    if (usage) Object.assign(response, { usage, timings });
    for (const { delta, finish_reason, logprobs } of choices ?? []) {
      if (finish_reason) response.choices[0].finish_reason = finish_reason;
      if (logprobs?.content) (response.choices[0].logprobs ??= { content: [] }).content.push(...logprobs.content);
      for (const field of ["content", "reasoning_content"]) if (delta[field]) message[field] = (message[field] ?? "") + delta[field];
      for (const { index, id, type, function: call } of delta.tool_calls ?? []) {
        const known = (message.tool_calls ??= [])[index] ??= { id, type: type ?? "function", function: { name: "", arguments: "" } };
        known.function.name += call?.name ?? "";
        known.function.arguments += call?.arguments ?? "";
      }
    }
  }
  if (!message.tool_calls) message.content ??= "";
  return response;
}

// apiKey() returns the current key, and engine() the loaded wllama instance or null while it loads.
// sampling has the settings the model's authors recommend, for what a request leaves out, and
// withoutThinking the ones that only apply when thinking is off.
export function createApi({ apiKey, modelId, sampling, withoutThinking, engine, onRequest, onUsage, onLoop, onCrash }) {
  const created = Math.floor(Date.now() / 1000);
  const model = { id: modelId, object: "model", created, owned_by: "this-browser-tab" };

  return async function handle(request) {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!path.startsWith("/v1")) {
      return json({ message: "An OpenAI-compatible API, served from a browser tab. Use /v1 as the base URL." }, path ? 404 : 200);
    }
    const key = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!sameKey(key, apiKey())) return failure(401, "Incorrect API key provided.", "invalid_request_error", "invalid_api_key");

    if (request.method === "GET" && path === "/v1/models") return json({ object: "list", data: [model] });
    if (request.method === "GET" && path === `/v1/models/${modelId}`) return json(model);
    if (request.method !== "POST" || path !== "/v1/chat/completions") {
      return failure(404, `Unknown request URL: ${request.method} ${path}`, "invalid_request_error", "unknown_url");
    }

    const llm = engine();
    if (!llm) return failure(503, "The model is still loading in the browser tab.", "server_error", "model_loading");
    let body;
    try {
      body = await request.json();
    } catch {
      return failure(400, "The request body is not valid JSON.");
    }
    if (!Array.isArray(body?.messages)) return failure(400, "Missing required parameter: 'messages'.");

    // Small models spend most of their tokens on thinking, so it is off unless it is asked for.
    const thinking = !!body.reasoning_effort && body.reasoning_effort !== "none";
    body.chat_template_kwargs = { enable_thinking: thinking, ...body.chat_template_kwargs };

    body = { ...sampling, ...(!thinking && withoutThinking), ...body };

    onRequest?.(body);
    return body.stream ? stream(llm, body, request.signal) : complete(llm, body, request.signal);
  };

  // Every request streams from the engine, so that a loop can be noticed and stopped.
  async function generate(llm, body, signal, onChunk) {
    const looping = new AbortController();
    let text = "", checked = 0, last;
    try {
      await llm.createChatCompletion({
        ...body,
        stream: true,
        stream_options: { ...body.stream_options, include_usage: true },
        timings_per_token: true,
        abortSignal: AbortSignal.any([signal, looping.signal]),
        onData(chunk) {
          if (looping.signal.aborted) return;
          last = chunk;
          const delta = chunk.choices?.[0]?.delta;
          text += delta?.content ?? delta?.reasoning_content ?? delta?.tool_calls?.[0]?.function?.arguments ?? "";
          if (text.length - checked > 200) {
            checked = text.length;
            if (isLooping(text)) looping.abort();
          }
          if (chunk.usage) onUsage?.(chunk.usage, chunk.timings);
          else if (!body.timings_per_token) chunk = { ...chunk, timings: undefined };
          onChunk(chunk);
        },
      });
    } catch (error) {
      if (!looping.signal.aborted || signal.aborted) throw error;
    }
    if (!looping.signal.aborted) return;
    // Ends like an answer that reached its length limit, which clients know how to handle.
    onLoop?.();
    const { id, created, object, system_fingerprint, timings } = last;
    const { prompt_n = 0, cache_n = 0, predicted_n = 0 } = timings ?? {};
    const usage = {
      prompt_tokens: prompt_n + cache_n, completion_tokens: predicted_n, total_tokens: prompt_n + cache_n + predicted_n,
      prompt_tokens_details: { cached_tokens: cache_n },
    };
    onUsage?.(usage, timings);
    onChunk({ id, created, object, system_fingerprint, choices: [{ index: 0, delta: {}, finish_reason: "length" }] });
    onChunk({ id, created, object, system_fingerprint, choices: [], usage, timings });
  }

  async function complete(llm, body, signal) {
    try {
      const chunks = [];
      await generate(llm, body, signal, (chunk) => chunks.push(chunk));
      return json({ ...joinChunks(chunks), model: modelId });
    } catch (error) {
      const { status, message, type, code } = engineFailure(error, onCrash);
      return failure(status, message, type, code);
    }
  }

  async function stream(llm, body, signal) {
    const wantsUsage = !!body.stream_options?.include_usage;
    const encoder = new TextEncoder();
    const gone = new AbortController();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    // A failed write means the visitor left, which must also stop the generation.
    const write = (text) => writer.write(encoder.encode(text)).catch(() => gone.abort());
    const send = (value) => write(`data: ${JSON.stringify(value)}\n\n`);

    let started, startFailed;
    const start = new Promise((resolve, reject) => { started = resolve; startFailed = reject; });
    let answered = false;
    const keepAlive = setInterval(() => write(": keep-alive\n\n"), KEEP_ALIVE_MS);

    const run = generate(llm, body, AbortSignal.any([signal, gone.signal]), (chunk) => {
      started();
      if (chunk.usage && !wantsUsage) {
        if (!chunk.choices?.length) return;
        chunk = { ...chunk, usage: undefined };
      }
      send({ ...chunk, model: modelId });
    });
    run.then(
      () => { started(); write("data: [DONE]\n\n"); },
      (error) => {
        if (!answered) return startFailed(error);
        const { message, type, code } = engineFailure(error, onCrash);
        send({ error: { message, type, param: null, code } });
      },
    ).finally(() => {
      clearInterval(keepAlive);
      writer.close().catch(() => {});
    });

    try {
      await Promise.race([start, new Promise((resolve) => setTimeout(resolve, FIRST_CHUNK_MS))]);
    } catch (error) {
      const { status, message, type, code } = engineFailure(error, onCrash);
      return failure(status, message, type, code);
    }
    answered = true;
    start.catch(() => {});
    return new Response(readable, {
      headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }
}
