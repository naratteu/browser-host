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

function engineFailure(error) {
  const message = error?.message ?? String(error);
  return /context|exceed/i.test(message)
    ? { status: 400, message, type: "invalid_request_error", code: "context_length_exceeded" }
    : { status: 500, message, type: "server_error", code: null };
}

// apiKey() returns the current key, and engine() the loaded wllama instance or null while it loads.
export function createApi({ apiKey, modelId, engine, onRequest, onUsage }) {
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

    onRequest?.(body);
    return body.stream ? stream(llm, body, request.signal) : complete(llm, body, request.signal);
  };

  async function complete(llm, body, signal) {
    try {
      const result = await llm.createChatCompletion({ ...body, stream: false, abortSignal: signal });
      onUsage?.(result.usage, result.timings);
      return json({ ...result, model: modelId });
    } catch (error) {
      const { status, message, type, code } = engineFailure(error);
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

    const run = llm.createChatCompletion({
      ...body,
      stream_options: { ...body.stream_options, include_usage: true },
      abortSignal: AbortSignal.any([signal, gone.signal]),
      onData(chunk) {
        started();
        if (chunk.usage) {
          onUsage?.(chunk.usage, chunk.timings);
          if (!wantsUsage) {
            if (!chunk.choices?.length) return;
            delete chunk.usage;
          }
        }
        send({ ...chunk, model: modelId });
      },
    });
    run.then(
      () => { started(); write("data: [DONE]\n\n"); },
      (error) => {
        if (!answered) return startFailed(error);
        const { message, type, code } = engineFailure(error);
        send({ error: { message, type, param: null, code } });
      },
    ).finally(() => {
      clearInterval(keepAlive);
      writer.close().catch(() => {});
    });

    try {
      await Promise.race([start, new Promise((resolve) => setTimeout(resolve, FIRST_CHUNK_MS))]);
    } catch (error) {
      const { status, message, type, code } = engineFailure(error);
      return failure(status, message, type, code);
    }
    answered = true;
    start.catch(() => {});
    return new Response(readable, {
      headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }
}
