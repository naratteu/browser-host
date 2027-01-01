const HF = "https://huggingface.co";

// What the authors recommend when thinking is off. With the engine's own defaults these small models
// fall into repeating themselves more easily.
const QWEN = { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 };

// Every model here has a torrent, made by ../torrents.mjs, except one in several files: a torrent here is for one file.
export const MODELS = [
  {
    id: "qwen3.5-2b", label: "Qwen3.5 2B (1.3 GB), balanced", sampling: QWEN,
    url: `${HF}/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf`,
  },
  {
    id: "minicpm5-2b", label: "MiniCPM5 2B (1.6 GB), careful but slow", sampling: { temperature: 1, top_p: 0.95, min_p: 0 },
    url: `${HF}/openbmb/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf`,
  },
  {
    id: "gemma-4-e2b", label: "Gemma 4 E2B (2.6 GB), for chat", sampling: { temperature: 1, top_p: 0.95, top_k: 64 },
    url: `${HF}/unsloth/gemma-4-E2B-it-qat-GGUF/resolve/main/gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf`,
  },
  {
    id: "lfm3-1.7b", label: "LFM3 1.7B (1.1 GB), smallest", sampling: { temperature: 0.1, top_k: 50, repeat_penalty: 1.1 },
    withoutThinking: { logit_bias: { 124901: -100, 124902: -100 } }, // <think> and </think>, which it writes even then
    url: `${HF}/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf`,
  },
  {
    id: "qwen3.5-4b", label: "Qwen3.5 4B (2.7 GB), for a strong GPU", sampling: QWEN,
    url: `${HF}/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf`,
  },
  {
    id: "lfm2.5-24b-a2b", label: "LFM2.5 24B (14.9 GB), for agents, needs 24 GB of memory", sampling: { temperature: 0.1, top_k: 50, repeat_penalty: 1.05 },
    url: `${HF}/unsloth/LFM2.5-24B-A2B-GGUF/resolve/main/LFM2.5-24B-A2B-UD-Q4_K_XL.gguf`,
  },
  {
    id: "qwen4-35b-a3b", label: "Qwen4 35B (30.9 GB), best for agents, needs 32 GB of memory", sampling: QWEN, torrent: false,
    url: `${HF}/unsloth/Qwen4-35B-A3B-GGUF/resolve/main/UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf`,
  },
];

// Browsers can only use trackers that speak WebSocket.
export const TRACKERS = ["wss://tracker.openwebtorrent.com", "wss://tracker.webtorrent.dev"];
export const PIECE_LENGTH = 4 << 20;
export const torrentOf = (id) => `torrents/${id}.torrent`;
