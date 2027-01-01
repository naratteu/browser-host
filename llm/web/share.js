// Sharing a model between visitors, with WebTorrent. A download only fills the engine's model
// cache, and seeding only reads, so the rest of the page does not know where a model came from.
//
// It runs in the page because WebRTC, which connects the tabs, does not exist in workers.
import WebTorrent from "./webtorrent.min.js";
import { CacheManager } from "./wllama/index.min.js";
import { PIECE_LENGTH, TRACKERS } from "./models.js";

const STALLED_MS = 60000;
const cache = new CacheManager();

async function cachedFile(url) {
  const entry = (await cache.list()).find(({ size, metadata }) => metadata.originalURL === url && metadata.originalSize === size);
  return entry ? cache.open(entry.name) : null;
}

// Lets WebTorrent read a file where it is, instead of keeping a second copy.
class FileStore {
  constructor(pieceLength, { file }) { Object.assign(this, { chunkLength: pieceLength, file }); }
  get(index, options, done) {
    if (typeof options === "function") return this.get(index, null, options);
    const start = index * this.chunkLength + (options?.offset ?? 0);
    const end = options?.length ? start + options.length : (index + 1) * this.chunkLength;
    this.file.slice(start, end).arrayBuffer().then((data) => done(null, new Uint8Array(data)), done);
  }
  put(index, data, done) { done(new Error("this file is read-only")); }
  close(done) { done(null); }
  destroy(done) { done(null); }
}

// One model, from download() or seed() until stop(). The model has a `url`, which names it in the
// cache, or a `file` the visitor chose. Its `torrent` is a .torrent's address or a magnet link, and
// is missing when nobody has made one yet.
export class Share {
  #client = new WebTorrent({ tracker: { announce: TRACKERS } });
  #stopped = new AbortController();
  #wires = [];
  traffic = { fromVisitors: 0, fromWeb: 0, sent: 0 };
  magnet = null; // set while seeding

  constructor({ url, file, torrent }) {
    Object.assign(this, { url, file, torrent });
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

  #count(torrent) {
    torrent.on("wire", (wire) => {
      this.#wires.push(wire);
      wire.on("download", (bytes) => { this.traffic[wire.type === "webSeed" ? "fromWeb" : "fromVisitors"] += bytes; });
      wire.on("upload", (bytes) => { this.traffic.sent += bytes; });
    });
    return torrent;
  }

  // A magnet link only names a torrent. Once a visitor has sent the torrent itself, it is kept.
  async #torrentFile() {
    const isMagnet = this.torrent.startsWith("magnet:");
    const response = isMagnet
      ? await (await caches.open("torrents")).match(this.url)
      : await fetch(this.torrent, { signal: this.#stopped.signal });
    if (isMagnet && !response) return null;
    if (!response.ok) throw new Error(`no torrent: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  // Puts the model in the cache, from visitors and its web address at once. Returns false if it was there.
  async download(onProgress) {
    if (await cachedFile(this.url)) return false;
    const id = await this.#torrentFile() ?? this.torrent;
    this.#stopped.signal.throwIfAborted();
    const torrent = this.#count(this.#client.add(id));
    let timer;
    await this.#untilStopped(new Promise((resolve, reject) => {
      torrent.on("metadata", () => {
        if (torrent.files.length !== 1 || !/\.gguf$/i.test(torrent.files[0].name)) reject(new Error("the link is not for a single GGUF file"));
      });
      torrent.on("done", resolve);
      let last = 0, lastAt = Date.now();
      timer = setInterval(() => {
        if (torrent.downloaded > last) [last, lastAt] = [torrent.downloaded, Date.now()];
        else if (Date.now() - lastAt > STALLED_MS) reject(new Error("no data for a minute"));
        if (torrent.length) onProgress({ loaded: last, total: torrent.length });
      }, 300);
    })).finally(() => clearInterval(timer));

    // Every piece has been checked against the torrent by now.
    await cache.write(await cache.getNameFromURL(this.url), torrent.files[0].stream(), {
      originalURL: this.url, originalSize: torrent.length, etag: "",
    });
    if (this.torrent.startsWith("magnet:")) await (await caches.open("torrents")).put(this.url, new Response(torrent.torrentFile));
    await this.#untilStopped(new Promise((resolve) => torrent.destroy({ destroyStore: true }, resolve)));
    return true;
  }

  // Passes the model on, after making a torrent for it if there is none.
  async seed() {
    const file = this.file ?? await cachedFile(this.url);
    if (!file) throw new Error("the model is not in the cache");
    let torrent;
    if (this.torrent) {
      const id = await this.#torrentFile();
      if (!id) throw new Error("the torrent of this model is not here");
      this.#stopped.signal.throwIfAborted();
      torrent = this.#count(this.#client.add(id, { store: FileStore, storeOpts: { file }, deselect: true }));
      await this.#untilStopped(new Promise((resolve) => torrent.on("ready", resolve)));
      if (torrent.progress < 1) throw new Error("the cached model is another version than the shared one");
    } else {
      // The same file always gets the same magnet link, because the name and piece length are fixed.
      const name = this.file?.name ?? decodeURIComponent(new URL(this.url).pathname.split("/").pop());
      torrent = this.#count(this.#client.seed(new File([file], name), {
        name, pieceLength: PIECE_LENGTH, urlList: this.url ? [this.url] : [],
        preloadedStore: new FileStore(PIECE_LENGTH, { file }),
      }));
      await this.#untilStopped(new Promise((resolve) => torrent.on("seed", resolve)));
    }
    const web = torrent.urlList.map((url) => `&ws=${encodeURIComponent(url)}`).join("");
    this.magnet = `magnet:?xt=urn:btih:${torrent.infoHash}&dn=${encodeURIComponent(torrent.name)}${web}`;
  }

  // Pieces of an unfinished download stay for the next time, unless they are to be discarded.
  async stop(reason = new Error("stopped"), { discard = false } = {}) {
    if (this.#stopped.signal.aborted) return;
    this.#stopped.abort(reason);
    await Promise.all(this.#client.torrents.map((torrent) => new Promise((resolve) => torrent.destroy({ destroyStore: discard }, resolve))));
    this.#client.destroy();
  }
}
