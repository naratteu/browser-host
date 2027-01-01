const HF = "https://huggingface.co";

// Every model here has a torrent, made by ../torrents.mjs.
export const MODELS = [
  { id: "qwen3.5-2b", label: "Qwen3.5 2B (1.3 GB), balanced", url: `${HF}/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf` },
  { id: "minicpm5-2b", label: "MiniCPM5 2B (1.6 GB), careful but slow", url: `${HF}/openbmb/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf` },
  { id: "gemma-4-e2b", label: "Gemma 4 E2B (2.6 GB), for chat", url: `${HF}/unsloth/gemma-4-E2B-it-qat-GGUF/resolve/main/gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf` },
  { id: "lfm3-1.7b", label: "LFM3 1.7B (1.1 GB), smallest", url: `${HF}/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf` },
  { id: "qwen3.5-4b", label: "Qwen3.5 4B (2.7 GB), for a strong GPU", url: `${HF}/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf` },
];
export const torrentOf = (id) => `torrents/${id}.torrent`;
