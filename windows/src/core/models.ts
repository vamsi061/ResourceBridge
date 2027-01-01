import fs from "node:fs";
import path from "node:path";
import { Failure, MiB, home, size } from "./util";
import { volumes } from "./monitor";
import { type Worker, runJob, workerJob } from "./ssh";

export interface Header {
  architecture?: string;
  quant?: string;
  context?: number;
  kvBytes?: number;
  layers?: number;
  valid: boolean;
}

export function parseHeader(data: Uint8Array): Header {
  const out: Header = { valid: false };
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder();
  let pos = 0;
  function number(n: number): number | null {
    if (pos + n > data.length) return null;
    let v = 0n;
    for (let i = 0; i < n; i++) v |= BigInt(data[pos + i]) << BigInt(8 * i);
    pos += n;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(v);
  }
  function str(): string | null {
    const len = number(8);
    if (len == null || len > 65536 || len > data.length - pos) return null;
    const s = decoder.decode(data.subarray(pos, pos + len));
    pos += len;
    return s;
  }
  const magic = number(4);
  const version = number(4);
  const tensors = number(8);
  const pairs = number(8);
  if (magic !== 0x46554747 || version == null || ![2, 3].includes(version)) return out;
  if (tensors == null || tensors <= 0 || tensors >= 1_000_000 || pairs == null || pairs >= 1_000_000) return out;
  out.valid = true;
  const meta: Record<string, number> = {};
  const widths: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  for (let i = 0; i < Math.min(pairs, 512); i++) {
    const key = str();
    const type = number(4);
    if (key == null || type == null) break;
    if (type === 8) {
      const s = str();
      if (s == null) break;
      if (key === "general.architecture") out.architecture = s;
    } else {
      const width = widths[type];
      if (!width) break;
      const v = number(width);
      if (v == null) break;
      meta[key] = v;
    }
  }
  const quantNames: Record<number, string> = {
    0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K",
    11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S",
    17: "Q5_K_M", 18: "Q6_K", 22: "IQ3_XS", 23: "IQ3_XXS", 26: "IQ3_S", 27: "IQ3_M", 32: "BF16",
  };
  if (meta["general.file_type"] != null) out.quant = quantNames[meta["general.file_type"]];
  if (out.architecture) {
    const arch = out.architecture;
    out.layers = meta[arch + ".block_count"];
    out.context = meta[arch + ".context_length"];
    const layers = meta[arch + ".block_count"];
    const emb = meta[arch + ".embedding_length"];
    const heads = meta[arch + ".attention.head_count"];
    if (layers && layers < 100000 && emb != null && heads && heads > 0 && emb >= heads && layers > 0) {
      out.kvBytes =
        4 * layers * (meta[arch + ".attention.key_length"] ?? emb / heads) * (meta[arch + ".attention.head_count_kv"] ?? heads);
    }
  }
  return out;
}

export interface Model {
  id: string;
  name: string;
  path: string;
  location: string;
  bytes: number;
  header: Header;
  problem?: string;
  remote: boolean;
  staging: boolean;
  quant: string;
}

export function modelQuant(name: string, header: Header): string {
  if (header.quant) return header.quant;
  const m = name.toUpperCase().match(/(?:I?Q[1-8](?:_[A-Z0-9]+)*|BF16|F16|F32)/);
  return m ? m[0] : "Unknown";
}

export interface Estimate {
  kv: number;
  overhead: number;
  needed: number;
  staging: number;
  verdict: string;
}

export function estimateModel(m: Model, context: number, available: number | null, disk: number | null): Estimate {
  const kv = Math.max(context, 0) * (m.header.kvBytes ?? 256 * 1024);
  const overhead = Math.max(512 * MiB, m.bytes * 0.12);
  const needed = m.bytes + kv + overhead;
  const staging = m.staging ? m.bytes : 0;
  let verdict: string;
  if (staging > 0 && (disk ?? 0) < staging + 256 * MiB) verdict = "Check staging space";
  else if (available != null) verdict = needed <= available ? "May fit" : "Insufficient headroom";
  else verdict = "Memory unknown";
  return { kv, overhead, needed, staging, verdict };
}

function inspectFile(
  filePath: string,
  name: string,
  bytes: number,
  location: string,
  staged: boolean
): Model {
  const header: Header = { valid: false };
  let problem: string | undefined;
  if (bytes < 24) problem = "File incomplete";
  else if (!staged) {
    try {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(65536);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        Object.assign(header, parseHeader(buf.subarray(0, n)));
      } finally {
        fs.closeSync(fd);
      }
      if (!header.valid) problem = "Invalid GGUF header or no model tensors";
    } catch {
      problem = "Cannot read weights";
    }
  }
  return { id: location + "|" + filePath + "|" + name, name, path: filePath, location, bytes, header, problem, remote: false, staging: staged, quant: "" };
}

export async function scanCatalog(roots: string[], ollamaRoots: string[]): Promise<Model[]> {
  const models: Model[] = [];
  const seen = new Set<string>();
  const networkDrives = new Set(volumes().filter((volume) => volume.remote).map((volume) => volume.path.toUpperCase()));
  const isNetworkPath = (filePath: string) => {
    if (filePath.startsWith("\\\\")) return true;
    const drive = path.parse(path.resolve(filePath)).root.toUpperCase();
    return networkDrives.has(drive);
  };

  function walk(dir: string, depth: number, visit: (file: string) => void, counter: { n: number }) {
    if (depth > 5 || counter.n > 6000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      counter.n++;
      if (counter.n > 6000) return;
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1, visit, counter);
      else if (e.isFile()) visit(full);
    }
  }

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    const volName = path.parse(path.resolve(root)).root.replace(/\\$/, "") || root;
    const counter = { n: 0 };
    walk(
      root,
      0,
      (full) => {
        const name = path.basename(full);
        if (!name.toLowerCase().endsWith(".gguf") || name.startsWith("ggml-vocab-")) return;
        const key = path.resolve(full).toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        let bytes = 0;
        try {
          bytes = fs.statSync(full).size;
        } catch {
          return;
        }
        let missing = false;
        const split = name.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
        if (split) {
          if (split[1] !== "00001") return;
          const total = Number(split[2]);
          if (total > 512 || total === 0) missing = true;
          else if (total > 1) {
            for (let i = 2; i <= total; i++) {
              const part =
                name.slice(0, split.index!) + "-" + String(i).padStart(5, "0") + "-of-" + String(total).padStart(5, "0") + ".gguf";
              try {
                const n = fs.statSync(path.join(path.dirname(full), part)).size;
                if (n > 24) bytes += n;
                else {
                  missing = true;
                  break;
                }
              } catch {
                missing = true;
                break;
              }
            }
          }
        }
        const tdrive = /[\\/]TDrive[\\/]/i.test(full);
        const network = tdrive || isNetworkPath(full);
        const model = inspectFile(full, name, bytes, tdrive ? "TDrive" : network ? "Network storage" : volName, network);
        if (missing) model.problem = "Missing or invalid split GGUF part";
        model.quant = modelQuant(name, model.header);
        models.push(model);
      },
      counter
    );
  }

  for (const root of ollamaRoots) {
    const base = path.join(root, "manifests");
    if (!fs.existsSync(base)) continue;
    const counter = { n: 0 };
    walk(
      base,
      0,
      (full) => {
        if (counter.n > 4000) return;
        try {
          if (fs.statSync(full).size >= 1_048_576) return;
          const obj = JSON.parse(fs.readFileSync(full, "utf8"));
          const layers: any[] = Array.isArray(obj.layers) ? obj.layers : [];
          const layer = layers.find((l) => l?.mediaType === "application/vnd.ollama.image.model");
          if (!layer || typeof layer.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(layer.digest)) return;
          const n = Number(layer.size);
          if (!isFinite(n) || n <= 0) return;
          const blob = path.join(root, "blobs", layer.digest.replace(":", "-"));
          const tdrive = /[\\/]TDrive[\\/]/i.test(root);
          const staged = tdrive || isNetworkPath(blob);
          const name = path.basename(path.dirname(full)) + ":" + path.basename(full);
          const m = inspectFile(blob, name, n, tdrive ? "Ollama · TDrive" : staged ? "Ollama · Network storage" : "Ollama", staged);
          try {
            if (fs.statSync(blob).size !== n) m.problem = "Missing or incomplete Ollama blob";
          } catch {
            m.problem = "Missing or incomplete Ollama blob";
          }
          m.quant = modelQuant(name, m.header);
          const key = blob.toLowerCase() + "#" + name;
          if (seen.has(key)) return;
          seen.add(key);
          models.push(m);
        } catch {}
      },
      counter
    );
  }
  return models.sort((a, b) => a.name.localeCompare(b.name));
}

export async function remoteModels(w: Worker): Promise<Model[]> {
  const out = await runJob(workerJob(w, { kind: "files" }), { timeout: 30 });
  const list: Model[] = [];
  for (const line of out.split(/\r?\n/)) {
    const idx = line.indexOf(" ");
    if (idx <= 0) continue;
    const n = Number(line.slice(0, idx));
    const filePath = line.slice(idx + 1).trim();
    if (!isFinite(n) || n <= 0 || !filePath.toLowerCase().endsWith(".gguf") || filePath.includes("ggml-vocab-")) continue;
    const name = filePath.split(/[\\/]/).pop() || filePath;
    list.push({
      id: w.name + "|" + filePath + "|" + name,
      name,
      path: filePath,
      location: w.name,
      bytes: n,
      header: { valid: false },
      remote: true,
      staging: true,
      quant: modelQuant(name, { valid: false }),
    });
  }
  return list;
}

export { runJob, size, home };
