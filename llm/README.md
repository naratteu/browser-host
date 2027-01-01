# A browser tab as an LLM API, over Portal

**Live:** https://naratteu.github.io/browser-host/llm/

Pick a small model and press Start. The tab downloads it, runs it on the computer's GPU, and answers
on a public HTTPS address in OpenAI's API format, with an API key. Any tool that accepts a custom
OpenAI base URL can use it for as long as the tab stays open.

```bash
curl https://llm-….example-relay.org/v1/chat/completions \
  -H "Authorization: Bearer sk-tab-…" -H "Content-Type: application/json" \
  -d '{"model": "qwen3.5-2b", "messages": [{"role": "user", "content": "Hello"}]}'
```

The page shows a ready-made setup for curl, opencode, the OpenAI Python SDK and environment variables.

## What works

- `GET /v1/models` and `POST /v1/chat/completions`, streaming or not
- tool calls, JSON schema output, and `usage` with cached tokens
- OpenAI-shaped errors, such as 401 for a wrong key and 400 `context_length_exceeded`
- a meter of requests and tokens on the page; nothing is billed

The Responses API (`/v1/responses`, which Codex uses) and Anthropic's Messages API are not there.

Thinking is off unless a request sets `reasoning_effort`, because a small model spends most of its
output on it.

## What to expect

Coding agents send long instructions. opencode 1.19 sends about 16,000 tokens before the first
answer, which took 75 seconds to read with Qwen3.5 2B on an Apple M3 Pro. Later steps reuse that
and took 1 to 4 seconds each. The context must be larger than those instructions.

Without WebGPU the model runs on one CPU thread and is very slow.

## Who can see what

The address is public, but every request except `/` needs the key. TLS ends in the tab, so the relay
forwards encrypted traffic. The address's private key and the API key are kept in this site's
`localStorage`, which is why both survive a reload.

## How

- `main.go`: the Portal connector. It turns each visit into a standard `Request`, calls a
  JavaScript handler, and streams the `Response` back. It knows nothing about models.
- `web/api.js`: that handler. Routes, key, server-sent events, errors, meter.
- `web/server.js`: a worker that holds the connector and [wllama](https://github.com/ngxson/wllama),
  which is llama.cpp's server code in WebAssembly and WebGPU. A worker, because browsers slow down
  the timers of background tabs.
- `web/page.js`: the page.

```bash
./build.sh                            # needs Go and npm
python3 -m http.server -d web 8080    # http://localhost:8080/?relay=https://your-relay
```

`?relay=` works as in [`portal/`](../portal/README.md).
