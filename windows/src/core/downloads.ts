import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Failure, MiB, dataDir, ensureDir, errMessage, fileSha256, home, rid, sha256Hex, size, nowStamp, sleep } from "./util";
import type { Worker } from "./ssh";
import { runJob, workerJob } from "./ssh";
import { diskStats } from "./monitor";

export type ModelSource = "Hugging Face" | "Ollama" | "Direct URL";

export interface Asset {
  name: string;
  url: string;
  bytes: number;
  sha?: string | null;
  etag?: string | null;
}

export function validAssetName(name: string): boolean {
  if (!name || Buffer.byteLength(name, "utf8") > 200) return false;
  if (name.startsWith(".") || name.startsWith("-")) return false;
  if (/[\x00-\x1f\x7f/\\:]/.test(name)) return false;
  return true;
}

export function makeAsset(name: string, url: string, bytes: number, sha?: string | null, etag?: string | null): Asset {
  if (!validAssetName(name) || !(bytes > 0 && bytes < 10_000_000_000_000) || (sha != null && !/^[a-f0-9]{64}$/.test(sha))) {
    throw new Failure("Invalid file name, size or SHA-256.");
  }
  const cleanEtag = etag && etag.startsWith('"') && etag.endsWith('"') ? etag : null;
  return { name, url, bytes, sha: sha ?? null, etag: cleanEtag };
}

export interface Variant {
  id: string;
  title: string;
  files: Asset[];
  bytes: number;
  quant: string;
  manifest?: string;
}

export function makeVariant(title: string, files: Asset[], manifest?: string): Variant {
  const bytes = files.reduce((a, f) => a + f.bytes, 0);
  const m = title.toUpperCase().match(/(?:I?Q[1-8](?:_[A-Z0-9]+)*|BF16|F16|F32)/);
  const quant = m ? m[0] : title.toLowerCase().endsWith("gguf") ? "GGUF" : "Unknown";
  return { id: files[0]?.url ?? title, title, files, bytes, quant, manifest };
}

export function assetResumable(a: Asset): boolean {
  return a.sha != null || a.etag != null;
}

function checkHttp(res: Response): void {
  if (res.status === 200 || res.status === 206) return;
  if (res.status === 401 || res.status === 403) throw new Failure("Access denied. Check repository access and your read token.");
  if (res.status === 404) throw new Failure("Model, revision or file not found.");
  throw new Failure(`Server returned HTTP ${res.status}.`);
}

function validateHttps(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Failure("Use a secure HTTPS URL without embedded credentials.");
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) {
    throw new Failure("Use a secure HTTPS URL without embedded credentials.");
  }
  return url;
}

function baseHeaders(token?: string | null, host?: string): Record<string, string> {
  const h: Record<string, string> = { "Accept-Encoding": "identity" };
  if (token && host === "huggingface.co") h["Authorization"] = "Bearer " + token;
  return h;
}

// ---- Token storage (per-user file under %APPDATA%\ResourceBridge) ----
const tokenFile = () => path.join(dataDir, "huggingface-token.txt");

export const TokenVault = {
  save(value: string): void {
    const token = value.trim();
    if (!/^hf_[a-zA-Z0-9_-]+$/.test(token)) throw new Failure("Enter a Hugging Face read token.");
    ensureDir(dataDir);
    fs.writeFileSync(tokenFile(), token, { mode: 0o600 });
  },
  forget(): void {
    try {
      fs.unlinkSync(tokenFile());
    } catch {}
  },
  read(): string | null {
    try {
      const t = fs.readFileSync(tokenFile(), "utf8").trim();
      return t || null;
    } catch {
      return null;
    }
  },
  has(): boolean {
    return this.read() != null;
  },
};

export interface HubReference {
  repo: string;
  revision: string | null;
  file: string | null;
}

export function parseHubReference(input: string): HubReference {
  const raw = input.trim();
  let parts: string[];
  if (raw.includes("://")) {
    const url = validateHttps(raw);
    if (url.hostname !== "huggingface.co") throw new Failure("Use a huggingface.co repository or file URL.");
    parts = url.pathname.split("/").filter(Boolean);
  } else {
    parts = raw.split("/");
  }
  const nameRe = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
  if (parts.length < 2 || !parts.slice(0, 2).every((p) => nameRe.test(p))) {
    throw new Failure("Enter owner/repository or a Hugging Face URL.");
  }
  const repo = parts.slice(0, 2).join("/");
  let revision: string | null = null;
  let file: string | null = null;
  if (parts.length > 2) {
    if (parts.length < 4 || !["blob", "resolve", "tree"].includes(parts[2]) || !/^[a-zA-Z0-9_.-]+$/.test(parts[3]) || parts[3] === "..") {
      throw new Failure("Unsupported repository link. Use a model or direct file URL.");
    }
    revision = parts[3];
    file = parts[2] === "tree" ? null : parts.slice(4).join("/");
  }
  return { repo, revision, file };
}

export function parseHubListing(data: any, ref: HubReference): Variant[] {
  const sha = data?.sha;
  const siblings: any[] = Array.isArray(data?.siblings) ? data.siblings : [];
  if (typeof sha !== "string" || !/^[a-f0-9]{40,64}$/.test(sha) || siblings.length > 60000) {
    throw new Failure("Unusable repository revision or listing.");
  }
  const root = `https://huggingface.co/${ref.repo}/resolve/${sha}`;
  const groups = new Map<string, { idx: number; count: number; path: string; asset: Asset }[]>();
  for (const entry of siblings) {
    const p = entry?.rfilename;
    if (typeof p !== "string") continue;
    const lower = p.toLowerCase();
    const n = Number(entry?.size);
    if (!(lower.endsWith(".gguf") || lower.endsWith(".safetensors")) || !(n > 0)) continue;
    if (!p.split("/").every((seg) => validAssetName(seg))) continue;
    const name = p.split("/").pop()!;
    if ((name.toLowerCase().includes("mmproj") || name.toLowerCase().startsWith("mtp-")) && ref.file !== p) continue;
    const url = root + "/" + p.split("/").map(encodeURIComponent).join("/");
    let asset: Asset;
    try {
      asset = makeAsset(name, url, n, entry?.lfs?.sha256 ?? null);
    } catch {
      continue;
    }
    let key = p;
    let idx = 1;
    let count = 1;
    const split = p.match(/-(\d{5})-of-(\d{5})(\.(?:gguf|safetensors))$/);
    if (split) {
      idx = Number(split[1]);
      count = Number(split[2]);
      key = p.slice(0, split.index!) + split[3];
    }
    const list = groups.get(key) ?? [];
    list.push({ idx, count, path: p, asset });
    groups.set(key, list);
  }
  const variants: Variant[] = [];
  for (const [key, group] of groups) {
    if (group.length === 0 || group.length > 512) continue;
    if (ref.file != null && !group.some((g) => g.path === ref.file)) continue;
    const sorted = [...group].sort((a, b) => a.idx - b.idx);
    if (!sorted.every((g, i) => g.idx === i + 1 && g.count === group.length)) continue;
    variants.push(makeVariant(key, sorted.map((g) => g.asset)));
  }
  if (variants.length === 0) throw new Failure("No complete GGUF or safetensors variants with known sizes were found.");
  return variants.sort((a, b) => a.bytes - b.bytes);
}

export function ollamaIdentifier(raw: string): [string, string, string] {
  const name = raw.trim().toLowerCase();
  const m = name.match(/^(?:([a-z0-9][a-z0-9_-]*)\/)?([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?$/);
  if (!m) throw new Failure("Enter an Ollama name such as gemma3:1b.");
  return [m[1] ?? "library", m[2], m[3] ?? "latest"];
}

export async function ollamaManifest(name: string): Promise<Variant> {
  const [owner, model, tag] = ollamaIdentifier(name);
  const url = `https://registry.ollama.ai/v2/${owner}/${model}/manifests/${tag}`;
  const res = await fetch(url, { headers: { "Accept-Encoding": "identity" }, redirect: "follow" });
  checkHttp(res);
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Failure("Unreadable Ollama manifest.");
  }
  const layers: any[] = [...(Array.isArray(data?.layers) ? data.layers : []), data?.config].filter(Boolean);
  const seen = new Set<string>();
  const files: Asset[] = [];
  for (const layer of layers) {
    const digest = String(layer?.digest ?? "");
    if (!digest.startsWith("sha256:")) throw new Failure("Unknown registry digest type.");
    if (seen.has(digest)) continue;
    seen.add(digest);
    const blobUrl = `https://registry.ollama.ai/v2/${owner}/${model}/blobs/${digest}`;
    files.push(
      makeAsset(digest.replace(":", "-"), blobUrl, Number(layer.size), digest.slice(7))
    );
  }
  if (files.length === 0 || files.length > 512) throw new Failure("No valid Ollama layers.");
  return makeVariant((owner === "library" ? "" : owner + "/") + model + ":" + tag, files, text);
}

export async function lookupVariants(input: string, source: ModelSource, token: string | null): Promise<Variant[]> {
  if (source === "Hugging Face") {
    const ref = parseHubReference(input);
    const rev = ref.revision ? "/revision/" + ref.revision : "";
    const url = `https://huggingface.co/api/models/${ref.repo}${rev}?blobs=true`;
    const res = await fetch(url, { headers: baseHeaders(token, "huggingface.co"), redirect: "follow" });
    checkHttp(res);
    return parseHubListing(await res.json(), ref);
  }
  if (source === "Direct URL") {
    const url = validateHttps(input);
    if (url.search || url.hash) throw new Failure("Use a stable HTTPS model URL ending in .gguf or .safetensors without a secret query string.");
    const ext = url.pathname.split(".").pop()?.toLowerCase();
    if (ext !== "gguf" && ext !== "safetensors") throw new Failure("Use a stable HTTPS model URL ending in .gguf or .safetensors without a secret query string.");
    const res = await fetch(url.toString(), { method: "HEAD", headers: baseHeaders(null), redirect: "follow" });
    checkHttp(res);
    const len = Number(res.headers.get("content-length"));
    const name = decodeURIComponent(url.pathname.split("/").pop() || "");
    const digest = res.headers.get("x-checksum-sha256")?.toLowerCase() ?? null;
    const sha = digest && /^[a-f0-9]{64}$/.test(digest) ? digest : null;
    const asset = makeAsset(name, url.toString(), len, sha, res.headers.get("etag"));
    return [makeVariant(name, [asset])];
  }
  return [await ollamaManifest(input)];
}

// ---- Destination ----
export interface Place {
  name: string;
  path: string;
  ssh?: string | null;
  hostID?: string | null;
}

export function makeLocalPlace(name: string, folder: string): Place {
  return { name, path: path.resolve(folder), ssh: null, hostID: null };
}

export function makeWorkerPlace(w: Worker, hostID: string): Place {
  return { name: w.name + " • SSH", path: "~/models", ssh: w.id, hostID };
}

export function validatePlace(place: Place): void {
  if (place.ssh) throw new Failure("The selected SSH worker is unavailable.");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(place.path);
  } catch {
    throw new Failure("The selected volume or folder is unavailable. Reconnect it or choose another folder.");
  }
  if (!stat.isDirectory()) throw new Failure("The selected destination is not a folder.");
  try {
    fs.accessSync(place.path, fs.constants.W_OK);
  } catch {
    throw new Failure("The selected directory is read only.");
  }
}

export function requireSpace(bytes: number, free: number | null, local: number | null, remote: boolean): void {
  const needed = Math.max(0, bytes);
  if (free != null && free < needed + 64 * MiB) {
    throw new Failure("Destination needs " + size(needed + 64 * MiB) + " including a safety reserve.");
  }
  if (remote && (local ?? 0) < needed + 256 * MiB) {
    throw new Failure("This mount may cache the whole transfer. Check local disk space.");
  }
}

export function checkPlaceSpace(place: Place, bytes: number): void {
  validatePlace(place);
  const stats = diskStats(place.path);
  requireSpace(bytes, stats.free, diskStats(home || "C:\\").free, false);
}

export type DownloadState =
  | "Queued" | "Fetching metadata" | "Checking compatibility" | "Downloading" | "Paused"
  | "Transferring" | "Verifying" | "Completed" | "Failed" | "Destination disconnected" | "Cancelled";

export const workingStates: DownloadState[] = ["Fetching metadata", "Checking compatibility", "Downloading", "Verifying", "Transferring"];

export interface DownloadRecord {
  id: string;
  source: ModelSource;
  variant: Variant;
  authenticated: boolean;
  target: Place;
  stage: Place | null;
  status: DownloadState;
  received: number;
  count: number;
  logs: string[];
  error: string | null;
  verifiedHashes: Record<string, string>;
  stageBytes: number;
  createdAt: number;
}

export function newRecord(
  source: ModelSource,
  variant: Variant,
  target: Place,
  stage: Place | null,
  authenticated: boolean
): DownloadRecord {
  return {
    id: rid(),
    source,
    variant,
    authenticated: authenticated && source === "Hugging Face",
    target,
    stage,
    status: "Queued",
    received: 0,
    count: 0,
    logs: [],
    error: null,
    verifiedHashes: {},
    stageBytes: 0,
    createdAt: Date.now(),
  };
}

export function recordProgress(r: DownloadRecord): number {
  return r.variant.bytes > 0 ? Math.min(1, r.received / r.variant.bytes) : 0;
}

export function recordLog(r: DownloadRecord, event: string): void {
  r.logs.push(nowStamp() + "  " + event);
  if (r.logs.length > 80) r.logs.splice(0, r.logs.length - 80);
}

export function partialPath(place: Place, jobId: string, name: string): string {
  return path.join(place.path, `.rb-${jobId}-${name}.part`);
}

const historyFile = path.join(dataDir, "downloads.json");

export function loadHistory(): DownloadRecord[] {
  if (!fs.existsSync(historyFile)) return [];
  const records: DownloadRecord[] = JSON.parse(fs.readFileSync(historyFile, "utf8"));
  for (const r of records) {
    if (r.status === "Queued" || workingStates.includes(r.status)) {
      r.status = "Paused";
      recordLog(r, "Interrupted. Check the destination and resume when ready.");
    }
  }
  return records;
}

export function saveHistory(records: DownloadRecord[]): void {
  ensureDir(dataDir);
  const tmp = historyFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
  fs.renameSync(tmp, historyFile);
}

export function ollamaStoreRoot(place: Place): string {
  if (place.ssh) {
    throw new Failure("Ollama pulls require a local model store. Select a local folder or use Hugging Face for SSH.");
  }
  if (path.resolve(place.path).toLowerCase() === path.resolve(home, "models").toLowerCase()) {
    return path.join(home, ".ollama", "models");
  }
  return path.join(place.path, "Ollama", "models");
}

export async function activeOllamaRoot(): Promise<string | null> {
  try {
    const out = await Bun.$`powershell.exe -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \"name='ollama.exe'\" | Select-Object -First 1 -ExpandProperty CommandLine"`.text();
    const m = out.match(/OLLAMA_MODELS=("?)([^"\s]+)\1/i);
    if (m && path.isAbsolute(m[2])) return path.resolve(m[2]);
    return null;
  } catch {
    return null;
  }
}

// ---- Cancellation ----
export class Cancelled extends Error {}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Cancelled("Cancelled");
}

// ---- HTTP transfer to local partial ----
async function downloadToPartial(
  asset: Asset,
  place: Place,
  part: string,
  offset: number,
  token: string | null,
  onProgress: (n: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (offset > 0 && !assetResumable(asset)) {
    throw new Failure("No strong validator is available for this partial. Start a fresh download.");
  }
  const url = validateHttps(asset.url);
  const headers = baseHeaders(token, url.hostname);
  if (offset > 0) {
    headers["Range"] = `bytes=${offset}-`;
    if (asset.etag) headers["If-Range"] = asset.etag;
  }
  let res: Response;
  try {
    res = await fetch(url.toString(), { headers, redirect: "follow", signal });
  } catch (e) {
    if (signal?.aborted) throw new Cancelled("Cancelled");
    throw new Failure(`Network error. Check the connection and retry. ${errMessage(e)}`.trim());
  }
  checkHttp(res);
  if (res.status === 206 || offset > 0) {
    const range = res.headers.get("content-range");
    if (!assetResumable(asset) || res.status !== 206 || range !== `bytes ${offset}-${asset.bytes - 1}/${asset.bytes}`) {
      throw new Failure("The server did not confirm the requested range. Partial retained without appending.");
    }
  }
  if (asset.etag) {
    const tag = res.headers.get("etag");
    if (tag !== asset.etag) throw new Failure("The server changed the file identity. Start a new download.");
  }
  const lenHeader = res.headers.get("content-length");
  if (lenHeader != null && Number(lenHeader) !== asset.bytes - offset) {
    throw new Failure("Unexpected response length. No data appended.");
  }
  validatePlace(place);
  let fd: number;
  try {
    const mode = offset === 0 ? (fs.existsSync(part) ? "r+" : "wx") : "r+";
    fd = fs.openSync(part, mode);
  } catch {
    throw new Failure("Cannot safely open the partial file on this volume.");
  }
  fs.ftruncateSync(fd, offset);
  let written = 0;
  try {
    if (offset > 0) {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size !== offset) throw new Failure("Partial file changed. No bytes appended.");
    }
    if (!res.body) throw new Failure("No response body.");
    const reader = res.body.getReader();
    let last = 0;
    try {
      while (true) {
        checkAbort(signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (offset + written + value.byteLength > asset.bytes) throw new Failure("Transfer exceeded the expected file size.");
        fs.writeSync(fd, value, 0, value.byteLength, offset + written);
        written += value.byteLength;
        const now = Date.now();
        if (now - last > 150 || offset + written === asset.bytes) {
          onProgress(offset + written);
          last = now;
        }
      }
    } catch (e) {
      if (signal?.aborted) throw new Cancelled("Cancelled");
      throw e;
    } finally {
      reader.releaseLock?.();
    }
    if (offset + written !== asset.bytes) throw new Failure("Transfer interrupted. The partial file is intact.");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  onProgress(offset + written);
}

function partLength(part: string): number {
  try {
    const st = fs.lstatSync(part);
    if (!st.isFile() || st.isSymbolicLink()) throw new Failure("Only ordinary files without links can be used.");
    return st.size;
  } catch (e) {
    if ((e as any)?.code === "ENOENT") return 0;
    if (e instanceof Failure) throw e;
    throw new Failure("Cannot inspect the selected file.");
  }
}

export function verifyDigest(file: string, bytes: number, sha: string | null): string {
  if (partLength(file) !== bytes) throw new Failure("File length differs from the manifest.");
  const actual = fileSha256(file, bytes);
  if (sha != null && sha !== actual) {
    throw new Failure(
      "SHA-256 verification failed. The file was retained for inspection. Choose a new destination or start a fresh download."
    );
  }
  return actual;
}

/** Publish a verified partial without ever replacing an existing final file. */
export function finalizeFile(part: string, final: string, bytes: number, hash: string): void {
  if (fs.existsSync(final)) {
    throw new Failure("The destination exists or the volume refused exclusive rename. Partial retained.");
  }
  try {
    fs.linkSync(part, final);
    fs.unlinkSync(part);
    return;
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      throw new Failure("The destination exists or the volume refused exclusive rename. Partial retained.");
    }
  }
  // Volume does not support hard links (for example FAT/exFAT). Use exclusive copy.
  try {
    fs.copyFileSync(part, final, fs.constants.COPYFILE_EXCL);
  } catch {
    throw new Failure("Provider refused exclusive creation. Verified partial retained.");
  }
  const again = verifyDigest(final, bytes, hash);
  if (again !== hash) throw new Failure("Destination verification failed. Partial retained.");
  try {
    fs.unlinkSync(part);
  } catch {}
}

// ---- SSH remote storage ----
function sshCommand(w: Worker, script: string) {
  return workerJob(w, { kind: "command", remote: `set -eu; umask 077; cd "$HOME"; ${script}` });
}

function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

async function sshFetch(
  worker: Worker,
  asset: Asset,
  job: DownloadRecord,
  expected: string | null,
  verifyOnly: boolean,
  token: string | null,
  onProgress: (n: number) => void,
  signal?: AbortSignal
): Promise<string> {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,199}$/.test(asset.name)) {
    throw new Failure("This name is unsupported by the SSH provider.");
  }
  const name = asset.name;
  const safe = shq(name);
  const src = "models/" + safe;
  const partial = shq(`models/.rb-${job.id}-${name}.part`);
  const check = `test ! -L models; test ! -L ${src}; test ! -L ${partial}; `;
  const info = (
    await runJob(sshCommand(worker, check + `if test -f ${src}; then echo final; elif test -f ${partial}; then stat -c %s ${partial}; else echo 0; fi`), { timeout: 25 })
  ).trim();
  const existing = info === "final";
  if (existing && !expected) throw new Failure("The remote file already exists with no known digest.");
  if (!existing) {
    const offset = Number(info);
    if (verifyOnly || !isFinite(offset) || offset < 0 || offset > asset.bytes) {
      throw new Failure("Remote file is missing or changed.");
    }
    if (offset < asset.bytes) {
      if (offset > 0 && !assetResumable(asset)) throw new Failure("No strong validator is available for this partial. Start a fresh download.");
      const url = validateHttps(asset.url);
      const headers = baseHeaders(token, url.hostname);
      if (offset > 0) {
        headers["Range"] = `bytes=${offset}-`;
        if (asset.etag) headers["If-Range"] = asset.etag;
      }
      const res = await fetch(url.toString(), { headers, redirect: "follow", signal });
      checkHttp(res);
      if (res.status === 206 || offset > 0) {
        if (!assetResumable(asset) || res.status !== 206 || res.headers.get("content-range") !== `bytes ${offset}-${asset.bytes - 1}/${asset.bytes}`) {
          throw new Failure("The server did not confirm the requested range. Partial retained without appending.");
        }
      }
      if (asset.etag && res.headers.get("etag") !== asset.etag) {
        throw new Failure("The server changed the file identity. Start a new download.");
      }
      const jobInfo = sshCommand(
        worker,
        check + `mkdir -p models; if test -e ${partial}; then test -f ${partial}; test $(stat -c %h ${partial}) = 1; test $(stat -c %s ${partial}) = ${offset}; fi; exec cat >> ${partial}`
      );
      const proc = Bun.spawn({
        cmd: [jobInfo.executable, ...jobInfo.args],
        stdin: "pipe",
        stdout: "ignore",
        stderr: "pipe",
      });
      let written = 0;
      let last = 0;
      try {
        const sink = proc.stdin as any;
        if (!res.body) throw new Failure("No response body.");
        const reader = res.body.getReader();
        try {
          while (true) {
            checkAbort(signal);
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            if (offset + written + value.byteLength > asset.bytes) throw new Failure("Transfer exceeded the expected file size.");
            await sink.write(value);
            written += value.byteLength;
            const now = Date.now();
            if (now - last > 300) {
              onProgress(offset + written);
              last = now;
            }
          }
        } finally {
          reader.releaseLock?.();
        }
        await sink.end();
        if (offset + written !== asset.bytes) throw new Failure("Transfer interrupted. The partial file is intact.");
      } catch (e) {
        try {
          (proc.stdin as any)?.end?.();
        } catch {}
        try {
          proc.kill();
        } catch {}
        if (e instanceof Cancelled) throw e;
        throw e;
      }
      const code = await proc.exited;
      if (code !== 0) throw new Failure("SSH destination is unavailable or the write failed. Retry to inspect the saved partial.");
      onProgress(offset + written);
    }
  }
  const source = existing ? src : partial;
  const raw = await runJob(sshCommand(worker, check + `test $(stat -c %s ${source}) = ${asset.bytes}; sha256sum ${source}`), {
    timeout: 3600,
  });
  const hash = raw.trim().split(/\s+/)[0] || "";
  if (!/^[a-f0-9]{64}$/.test(hash) || (expected && expected !== hash)) {
    throw new Failure("Remote SHA-256 mismatch. Partial retained.");
  }
  if (!existing) {
    await runJob(sshCommand(worker, check + `ln ${partial} ${src} && unlink ${partial}`), { timeout: 20 });
  }
  return hash;
}

// ---- Ollama pull ----
async function pullOllama(
  job: DownloadRecord,
  verifyOnly: boolean,
  onEvent: (e: any) => void,
  signal?: AbortSignal
): Promise<void> {
  const root = ollamaStoreRoot(job.target);
  const tag = ollamaIdentifier(job.variant.title);
  const [owner, name, label] = tag;
  const manifestPath = path.join(root, "manifests", "registry.ollama.ai", owner, name, label);
  const blobsDir = path.join(root, "blobs");
  if (!verifyOnly) {
    validatePlace(job.target);
    checkPlaceSpace(job.target, job.variant.bytes);
  }
  ensureDir(blobsDir);
  ensureDir(path.dirname(manifestPath));
  let base = 0;
  let index = 0;
  let total = job.variant.files.reduce((a, f) => a + f.bytes, 0);
  if (!verifyOnly && job.variant.manifest) {
    fs.writeFileSync(manifestPath, job.variant.manifest);
  }
  for (const asset of job.variant.files) {
    checkAbort(signal);
    const done = base;
    const progress = (n: number) => onEvent({ type: "progress", received: done + n, count: index });
    const final = path.join(blobsDir, asset.name);
    const part = path.join(blobsDir, `.rb-${job.id}-${asset.name}.part`);
    const expected = asset.sha ?? job.verifiedHashes[asset.name] ?? null;
    let hash: string;
    if (verifyOnly || fs.existsSync(final)) {
      if (!expected) throw new Failure("A blob with this name already exists. Choose another store.");
      onEvent({ type: "state", status: "Verifying", text: `Verifying existing blob ${index + 1}` });
      hash = verifyDigest(final, asset.bytes, expected);
    } else {
      const offset = partLength(part);
      if (offset > asset.bytes) throw new Failure("Partial file is larger than the published size.");
      if (offset < asset.bytes) {
        onEvent({ type: "state", status: "Downloading", text: `Downloading layer ${index + 1} of ${job.variant.files.length}` });
        await downloadToPartial(
          asset,
          { name: "Ollama store", path: blobsDir },
          part,
          offset,
          null,
          progress,
          signal
        );
      }
      checkAbort(signal);
      onEvent({ type: "state", status: "Verifying", text: "Comparing SHA-256 with the published digest" });
      hash = verifyDigest(part, asset.bytes, expected);
      finalizeFile(part, final, asset.bytes, hash);
    }
    onEvent({ type: "hash", name: asset.name, hash });
    base += asset.bytes;
    index++;
    onEvent({ type: "progress", received: base, count: index });
  }
  checkAbort(signal);
  // Final check: manifest and all layers exist.
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  for (const layer of [...(manifest.layers ?? []), manifest.config]) {
    if (!layer?.digest) continue;
    const blob = path.join(blobsDir, String(layer.digest).replace(":", "-"));
    if (!fs.existsSync(blob)) throw new Failure("Ollama store is incomplete after pull.");
  }
}

async function copyVerified(
  source: string,
  part: string,
  place: Place,
  expected: number,
  onProgress: (n: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const offset = partLength(part);
  if (offset > expected) throw new Failure("Invalid staging partial.");
  const inFd = fs.openSync(source, "r");
  let outFd: number;
  try {
    outFd = fs.openSync(part, offset === 0 ? "wx" : "r+");
  } catch {
    fs.closeSync(inFd);
    throw new Failure("Provider did not allow creating a partial file.");
  }
  try {
    const st = fs.fstatSync(outFd);
    if (!st.isFile() || st.size !== offset) throw new Failure("Destination partial changed.");
    if (offset > 0) fs.ftruncateSync(outFd, offset);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    let last = 0;
    while (n < expected) {
      checkAbort(signal);
      const check = n < offset;
      const wanted = Math.min(1024 * 1024, (check ? offset : expected) - n);
      const read = fs.readSync(inFd, buf, 0, wanted, n);
      if (read <= 0) throw new Failure("Staging transfer was interrupted.");
      if (check) {
        const existing = Buffer.allocUnsafe(read);
        fs.readSync(outFd, existing, 0, read, n);
        if (!existing.equals(buf.subarray(0, read))) throw new Failure("Destination partial differs from the verified source.");
      } else {
        fs.writeSync(outFd, buf, 0, read, n);
      }
      n += read;
      const now = Date.now();
      if (now - last > 300) {
        validatePlace(place);
        onProgress(n);
        last = now;
      }
    }
    fs.fsyncSync(outFd);
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

export async function runDownload(
  job: DownloadRecord,
  workers: Worker[],
  verifyOnly: boolean,
  onEvent: (e: any) => void,
  signal?: AbortSignal
): Promise<void> {
  if (
    !job.variant.files.length ||
    job.variant.files.length > 512 ||
    !job.variant.files.every((f) => validAssetName(f.name) && f.bytes > 0 && f.bytes < 10_000_000_000_000)
  ) {
    throw new Failure("Unusable download manifest.");
  }
  onEvent({ type: "state", status: "Checking compatibility", text: "Validating destination and required space" });
  if (job.source === "Ollama") {
    await pullOllama(job, verifyOnly, onEvent, signal);
    return;
  }
  const primary: Place = verifyOnly ? job.target : job.stage ?? job.target;
  if (job.stage && (path.resolve(job.stage.path) === path.resolve(job.target.path) || job.target.ssh)) {
    throw new Failure("Choose separate storage for staging and a final destination.");
  }
  let remoteWorker: Worker | null = null;
  if (primary.ssh) {
    const worker = workers.find((w) => w.enabled && w.id === primary.ssh && !w.windows);
    if (!worker) throw new Failure("The selected SSH worker is unavailable. Reconnect it or choose another folder.");
    remoteWorker = worker;
    if (!verifyOnly) {
      const raw = await runJob(workerJob(worker, { kind: "probe" }), { timeout: 23 });
      const idMatch = raw.match(/^id=(.+)$/m);
      if (!idMatch || idMatch[1].trim() !== primary.hostID) {
        throw new Failure("The selected SSH worker changed identity. Reconnect it or choose another folder.");
      }
      const spaceMatch = raw.match(/^space=(.+)$/m);
      const space = Number(spaceMatch?.[1] ?? 0);
      if (space < job.variant.bytes + 64 * MiB) throw new Failure("Insufficient verified space on the SSH worker.");
    }
  } else {
    validatePlace(primary);
    if (!verifyOnly) {
      let needs = 0;
      for (const file of job.variant.files) {
        const final = path.join(primary.path, file.name);
        if (!fs.existsSync(final)) {
          const part = partLength(partialPath(primary, job.id, file.name));
          needs += Math.max(0, file.bytes - part);
        }
      }
      checkPlaceSpace(primary, needs);
    }
  }
  if (job.stage && !verifyOnly) validatePlace(job.target);

  let base = 0;
  const token = job.authenticated ? TokenVault.read() : null;
  const files = job.variant.files;
  for (let index = 0; index < files.length; index++) {
    checkAbort(signal);
    const asset = files[index];
    const done = base;
    const expected = asset.sha ?? job.verifiedHashes[asset.name] ?? null;
    const progress = (n: number) => {
      onEvent({ type: "progress", received: done + n, count: index });
      if (job.stage && !verifyOnly) onEvent({ type: "staged", bytes: done + n });
    };
    let hash: string;
    if (remoteWorker) {
      hash = await sshFetch(remoteWorker, asset, job, expected, verifyOnly, token, progress, signal);
    } else {
      const final = path.join(primary.path, asset.name);
      if (verifyOnly || fs.existsSync(final)) {
        if (!expected) throw new Failure("A file with this name already exists. Choose another folder to avoid overwriting it.");
        onEvent({ type: "state", status: "Verifying", text: `Verifying existing file ${index + 1}` });
        hash = verifyDigest(final, asset.bytes, expected);
      } else {
        const part = partialPath(primary, job.id, asset.name);
        const offset = partLength(part);
        if (offset > asset.bytes) throw new Failure("Partial file is larger than the published size.");
        if (offset < asset.bytes) {
          onEvent({
            type: "state",
            status: "Downloading",
            text: offset > 0 ? `Requesting range at byte ${offset}` : `Downloading file ${index + 1} of ${files.length}`,
          });
          await downloadToPartial(asset, primary, part, offset, token, progress, signal);
        }
        checkAbort(signal);
        onEvent({
          type: "state",
          status: "Verifying",
          text: asset.sha == null ? "Checking length and recording a local SHA-256" : "Comparing SHA-256 with the published digest",
        });
        hash = verifyDigest(part, asset.bytes, expected);
        validatePlace(primary);
        checkAbort(signal);
        finalizeFile(part, final, asset.bytes, hash);
      }
    }
    onEvent({ type: "hash", name: asset.name, hash });
    if (job.stage && !verifyOnly) {
      onEvent({ type: "staged", bytes: done + asset.bytes });
      validatePlace(job.target);
      const destination = path.join(job.target.path, asset.name);
      if (!fs.existsSync(destination)) {
        checkPlaceSpace(job.target, asset.bytes);
        onEvent({ type: "state", status: "Transferring", text: `Copying verified file ${index + 1} from staging` });
        const primaryFinal = path.join(primary.path, asset.name);
        const partial = partialPath(job.target, job.id, asset.name);
        await copyVerified(primaryFinal, partial, job.target, asset.bytes, progress, signal);
        onEvent({ type: "state", status: "Verifying", text: "Re-reading the destination before publishing" });
        verifyDigest(partial, asset.bytes, hash);
        validatePlace(job.target);
        finalizeFile(partial, destination, asset.bytes, hash);
      } else {
        verifyDigest(destination, asset.bytes, hash);
      }
    }
    base += asset.bytes;
    onEvent({ type: "progress", received: base, count: index + 1 });
  }
}

// ---- Storage copy ----
export async function copyFileResumable(
  source: string,
  folder: string,
  onProgress: (f: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const st = fs.statSync(source);
  if (!st.isFile() || st.size <= 0) throw new Failure("Only regular non-empty files can be copied.");
  const name = path.basename(source);
  const final = path.join(folder, name);
  const part = path.join(folder, "." + name + ".resourcebridge-part");
  if (fs.existsSync(final) || path.resolve(source) === path.resolve(part)) {
    throw new Failure("Destination already exists. Choose another directory.");
  }
  const inFd = fs.openSync(source, "r");
  let outFd: number;
  try {
    outFd = fs.openSync(part, fs.existsSync(part) ? "r+" : "wx+");
  } catch {
    fs.closeSync(inFd);
    throw new Failure("Cannot open partial file. Check write permission and provider support.");
  }
  try {
    const before = fs.fstatSync(outFd);
    if (!before.isFile() || before.size > st.size) throw new Failure("Cannot safely resume this partial file.");
    const remaining = st.size - before.size;
    const stats = diskStats(folder);
    if (stats.free != null && stats.free < remaining) throw new Failure("Insufficient destination space.");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    let last = 0;
    while (offset < st.size) {
      checkAbort(signal);
      const checking = offset < before.size;
      const wanted = Math.min(1024 * 1024, (checking ? before.size : st.size) - offset);
      const n = fs.readSync(inFd, buf, 0, wanted, offset);
      if (n <= 0) throw new Failure("Source changed or became unavailable. Partial copy retained.");
      if (checking) {
        const existing = Buffer.allocUnsafe(n);
        fs.readSync(outFd, existing, 0, n, offset);
        if (!existing.equals(buf.subarray(0, n))) throw new Failure("Partial copy differs from source. No data was overwritten.");
      } else {
        fs.writeSync(outFd, buf, 0, n, offset);
      }
      offset += n;
      const now = Date.now();
      if (now - last > 120) {
        onProgress(offset / st.size);
        last = now;
      }
    }
    fs.fsyncSync(outFd);
    const after = fs.fstatSync(inFd);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
      throw new Failure("Could not verify or finalize the partial copy. The source changed.");
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
  finalizeCopiedFile(part, final, st.size);
  onProgress(1);
}

function finalizeCopiedFile(part: string, final: string, bytes: number): void {
  if (fs.existsSync(final)) {
    throw new Failure("Destination already exists. Choose another directory.");
  }
  try {
    fs.linkSync(part, final);
    fs.unlinkSync(part);
    return;
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new Failure("Destination already exists. Choose another directory.");
  }
  try {
    fs.copyFileSync(part, final, fs.constants.COPYFILE_EXCL);
  } catch {
    throw new Failure("Could not finalize the partial copy. Existing target or unsupported operation.");
  }
  const h = fileSha256(part, bytes);
  if (fileSha256(final, bytes) !== h) throw new Failure("Could not verify or finalize the partial copy.");
  try {
    fs.unlinkSync(part);
  } catch {}
}

export { os, sleep, sha256Hex };
