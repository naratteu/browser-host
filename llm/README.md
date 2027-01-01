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

Small models can get stuck repeating themselves. The page fills in the sampling settings each model's
authors recommend, unless a request has its own, and ends an answer with `finish_reason: "length"` when
it notices the same piece of text over and over.

## Models

The browser downloads the model once and keeps it. Measured on an Apple M3 Pro on
2027-01-01, with thinking off. The agent task was one run of opencode 1.19: find a bug through a
failing test, fix it, and run the test again.

| Model | 8 small tool-call checks | Agent task | Read / write, tokens per second |
| --- | --- | --- | --- |
| Qwen3.5 2B | 6 | solved, 2 min 15 s | 323 / 45 |
| MiniCPM5 2B | 8 | solved, 3 min 51 s | 196 / 36 |
| Gemma 4 E2B | 6 | gave up | 536 / 34 |
| LFM3 1.7B | 5 | changed the test instead of the bug | 319 / 53 |

Qwen3.5 4B is listed but was not measured. Any other GGUF file can be used, from this computer or by
its URL. LFM3 has its
own license, which does not cover commercial use by companies with $10 million or more in revenue.

## Sharing the model

With "Share the model with other visitors" on, the tab downloads the model from other visitors' tabs and
from Hugging Face at the same time, and passes it on while it serves. It is off by default, because
other visitors and the trackers can see the computer's IP address, and because it uses upload bandwidth.

This is BitTorrent over WebRTC, with [WebTorrent](https://github.com/webtorrent/webtorrent). Each
listed model has a torrent in `web/torrents/`, whose checksums every piece must match, whoever sent it.
Hugging Face is a web seed in it, so a model with no other visitors still downloads. If nothing
arrives for a minute, the page downloads from Hugging Face without the torrent.

While a tab shares, it shows a link that opens this page with its model: `?model=` and a listed id, or a
magnet link. That also works for a GGUF file picked from the computer, which nobody else hosts: others
download it from that tab, and then from each other. It is gone once no tab that has it is open. A
linked model is kept apart from the listed ones, and the page says that someone else chose it.

- With Hugging Face blocked, LFM3 1.7B (1.1 GB) came entirely from one other tab, in 90 seconds.
  That was two tabs on one computer.
- Between two computers, both behind NAT, a tab sent about 4 MB/s. Some networks block WebRTC.
- Ordinary torrent clients mostly cannot join, because browsers only speak WebRTC.
- Tabs find each other through two public trackers. Without those, only Hugging Face is left.

## What to expect

Coding agents send long instructions. opencode sends about 15,000 tokens before the first answer,
which took 75 seconds to read with Qwen3.5 2B and 200 seconds with MiniCPM5 2B. Later steps reuse
them and take seconds. The context must be larger than those instructions.

Chrome decides which GPU a page gets, and the log on the page names it. On a computer with two, turn
on `chrome://flags/#force-high-performance-gpu` if it names the weaker one.

Without WebGPU the model runs on one CPU thread and is very slow.

## Who can see what

The address is public, but every request except `/` needs the key. TLS ends in the tab, so the relay
forwards encrypted traffic. The address's private key and the API key are kept in this site's
`localStorage`, which is why both survive a reload. A second tab gets a temporary address, because two
tabs on one address would keep cutting each other off.

## How

- `main.go`: the Portal connector. It turns each visit into a standard `Request`, calls a
  JavaScript handler, and streams the `Response` back. It knows nothing about models.
- `web/api.js`: that handler. Routes, key, server-sent events, errors, meter.
- `web/server.js`: a worker that holds the connector and [wllama](https://github.com/ngxson/wllama),
  which is llama.cpp's server code in WebAssembly and WebGPU. A worker, because browsers slow down
  the timers of background tabs.
- `web/page.js`: the page.
- `web/share.js`: sharing. It only fills and reads the engine's model cache. `web/models.js` lists the
  models, and `node torrents.mjs` makes the torrents for new ones.

```bash
./build.sh                            # needs Go and npm
python3 -m http.server -d web 8080    # http://localhost:8080/?relay=https://your-relay
```

`?relay=` works as in [`portal/`](../portal/README.md).
