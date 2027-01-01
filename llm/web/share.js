// Sharing a model between visitors, with WebTorrent. It only fills the engine's model cache and
// reads from it, so the rest of the page does not know where a model came from.
//
// It runs in the page because WebRTC, which connects the tabs, does not exist in workers.
import WebTorrent from "./webtorrent.min.js";
import { CacheManager } from "./wllama/index.min.js";

const STALLED_MS = 60000;
const cache = new CacheManager();

async function cachedFile(url) {
  const entry = (await cache.list()).find(({ size, metadata }) => metadata.originalURL === url && metadata.originalSize === size);
  return entry ? cache.open(entry.name) : null;
}

// Lets WebTorrent read the file in the cache, instead of keeping a second copy.
class CachedFileStore {
  constructor(pieceLength, { file }) { Object.assign(this, { chunkLength: pieceLength, file }); }
  get(index, options, done) {
    if (typeof options === "function") return this.get(index, null, options);
    const start = index * this.chunkLength + (options?.offset ?? 0);
    const end = options?.length ? start + options.length : (index + 1) * this.chunkLength;
    this.file.slice(start, end).arrayBuffer().then((data) => done(null, new Uint8Array(data)), done);
  }
  put(index, data, done) { done(new Error("the cached model is read-only")); }
  close(done) { done(null); }
  destroy(done) { done(null); }
}

// One model, from download() or seed() until stop().
export class Share {
  #client = new WebTorrent();
  #stopped = new AbortController();
  #wires = [];
  traffic = { fromVisitors: 0, fromWeb: 0, sent: 0 };

  constructor({ url, torrent }) {
    Object.assign(this, { url, torrent });
    this.#client.on("error", (error) => this.stop(error));
  }

  get visitors() {
    return this.#wires.filter(({ type, destroyed }) => type !== "webSeed" && !destroyed).length;
  }

  #untilStopped(promise) {
    const { signal } = this.#stopped;
    return Promise.race([promise, new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
    })]);
  }

  // Resolves once the pieces that are already here have been checked.
  async #add(options) {
    const response = await fetch(this.torrent, { signal: this.#stopped.signal });
    if (!response.ok) throw new Error(`no torrent: HTTP ${response.status}`);
    const file = new Uint8Array(await response.arrayBuffer());
    this.#stopped.signal.throwIfAborted();
    const added = this.#client.add(file, options);
    added.on("wire", (wire) => {
      this.#wires.push(wire);
      wire.on("download", (bytes) => { this.traffic[wire.type === "webSeed" ? "fromWeb" : "fromVisitors"] += bytes; });
      wire.on("upload", (bytes) => { this.traffic.sent += bytes; });
    });
    await this.#untilStopped(new Promise((resolve) => added.on("ready", resolve)));
    return added;
  }

  // Puts the model in the cache, from visitors and Hugging Face at once. Returns false if it was there.
  async download(onProgress) {
    if (await cachedFile(this.url)) return false;
    const torrent = await this.#add();
    let timer;
    await this.#untilStopped(new Promise((resolve, reject) => {
      if (torrent.done) return resolve();
      torrent.on("done", resolve);
      let last = 0, lastAt = Date.now();
      timer = setInterval(() => {
        if (torrent.downloaded > last) [last, lastAt] = [torrent.downloaded, Date.now()];
        else if (Date.now() - lastAt > STALLED_MS) reject(new Error("no data for a minute"));
        onProgress({ loaded: last, total: torrent.length });
      }, 300);
    })).finally(() => clearInterval(timer));

    // Every piece has been checked against the torrent by now.
    await cache.write(await cache.getNameFromURL(this.url), torrent.files[0].stream(), {
      originalURL: this.url, originalSize: torrent.length, etag: "",
    });
    await this.#untilStopped(new Promise((resolve) => torrent.destroy({ destroyStore: true }, resolve)));
    return true;
  }

  // Passes the cached model on.
  async seed() {
    const file = await cachedFile(this.url);
    if (!file) throw new Error("the model is not in the cache");
    const torrent = await this.#add({ store: CachedFileStore, storeOpts: { file }, deselect: true });
    if (torrent.progress < 1) throw new Error("the cached model is another version than the shared one");
  }

  // Pieces of an unfinished download stay for the next time, unless they are to be discarded.
  async stop(reason = new Error("stopped"), { discard = false } = {}) {
    if (this.#stopped.signal.aborted) return;
    this.#stopped.abort(reason);
    await Promise.all(this.#client.torrents.map((torrent) => new Promise((resolve) => torrent.destroy({ destroyStore: discard }, resolve))));
    this.#client.destroy();
  }
}
