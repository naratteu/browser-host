// Makes a torrent for every listed model that has none yet: node torrents.mjs [folder with the files]
// A file that is not in the folder is read from Hugging Face. After a model changes there, delete its
// torrent and run this again.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import createTorrent from "create-torrent";
import { MODELS, torrentOf } from "./web/models.js";

// Browsers can only use trackers that speak WebSocket.
const TRACKERS = [["wss://tracker.openwebtorrent.com"], ["wss://tracker.webtorrent.dev"]];

mkdirSync(new URL("web/torrents", import.meta.url), { recursive: true });
for (const { id, url } of MODELS) {
  const output = new URL(`web/${torrentOf(id)}`, import.meta.url);
  if (existsSync(output)) continue;
  const head = await fetch(url, { method: "HEAD", redirect: "manual" });
  const [size, sha256, commit] = ["x-linked-size", "x-linked-etag", "x-repo-commit"].map((name) => head.headers.get(name)?.replaceAll('"', ""));
  const pinned = url.replace("/main/", `/${commit}/`); // the pieces only match this version of the file

  const name = url.split("/").pop();
  const local = process.argv[2] && `${process.argv[2]}/${name}`;
  const source = local && existsSync(local) ? createReadStream(local) : Readable.fromWeb((await fetch(pinned)).body);
  const hash = createHash("sha256");
  source.on("data", (chunk) => hash.update(chunk));
  source.pause();
  Object.assign(source, { name, size: Number(size) });
  const torrent = await new Promise((resolve, reject) => createTorrent(source, {
    name, pieceLength: 4 << 20, urlList: [pinned], announceList: TRACKERS,
  }, (error, made) => (error ? reject(error) : resolve(made))));
  if (hash.digest("hex") !== sha256) throw new Error(`${name} is not the file on Hugging Face`);
  writeFileSync(output, torrent);
  console.log(id, commit, `${torrent.length} bytes`);
}
