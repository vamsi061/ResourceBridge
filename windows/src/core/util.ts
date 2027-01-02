import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const home = os.homedir();
export const dataDir = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "ResourceBridge");
export const GiB = 2 ** 30;
export const MiB = 2 ** 20;
export const KiB = 2 ** 10;

export class Failure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Failure";
  }
}

export function errMessage(e: unknown): string {
  if (e instanceof Failure) return e.message;
  if (e instanceof Error) return e.message || "Unknown error.";
  return String(e);
}

export function rid(): string {
  return crypto.randomUUID();
}

export function size(bytes: number | null | undefined, precision = 1): string {
  if (bytes == null || !isFinite(bytes) || bytes < 0) return "Unknown";
  const unit = bytes >= GiB ? GiB : bytes >= MiB ? MiB : KiB;
  const label = unit === GiB ? "GiB" : unit === MiB ? "MiB" : "KiB";
  return (bytes / unit).toFixed(precision) + " " + label;
}

export function expandHome(p: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

export function sha256Hex(data: Uint8Array | string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(data as any);
  return h.digest("hex");
}

export function fileSha256(filePath: string, bytes?: number, onProgress?: (read: number) => void): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const h = new Bun.CryptoHasher("sha256");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (bytes != null && total > bytes) throw new Failure("File grew during verification.");
      h.update(buf.subarray(0, n));
      onProgress?.(total);
    }
    return h.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export interface RunOptions {
  timeout?: number; // seconds
  onOutput?: (chunk: string) => void;
  env?: Record<string, string>;
  cwd?: string;
  stdinPipe?: boolean;
  signal?: AbortSignal;
}

export interface RunResult {
  stdout: string;
  exitCode: number;
}

const CHILD_MESSAGES: [string, string][] = [
  ["host key verification failed", "Host key is unverified or changed. Verify its fingerprint first."],
  ["permission denied", "SSH authentication failed. Check your agent, identity file and username."],
  ["address already in use", "Port in use. Select another port."],
  ["connection refused", "Connection refused. Check the host, port and RPC service."],
  ["protocol version", "RPC protocol mismatch. Match worker and coordinator builds."],
  ["failed to connect", "RPC connection failed. Check the worker and tunnel."],
  ["no such file", "Required file or binary was not found."],
  ["not found", "Command unavailable on this host."],
  ["invalid device", "Device unavailable. Refresh the RPC list."],
  ["out of memory", "Out of memory. Reduce context or adjust the split."],
];

export function mapProcessError(output: string, code: number): string {
  const lower = output.toLowerCase();
  if (lower.includes("remote host identification has changed")) {
    return "The SSH host key changed. Verify the new fingerprint, remove the old key from known_hosts, then retry.";
  }
  for (const [key, value] of CHILD_MESSAGES) {
    if (lower.includes(key)) return value;
  }
  return `Process stopped or timed out (exit ${code}).`;
}

export function which(names: string[]): string | null {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return null;
}

export async function runProcess(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn({
      cmd: [cmd, ...args],
      stdin: opts.stdinPipe ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...(opts.env || {}) } as Record<string, string>,
      cwd: opts.cwd,
    });
  } catch (e) {
    throw new Failure(`Cannot start ${path.basename(cmd)}: ${errMessage(e)}`);
  }
  const decoder = new TextDecoder();
  let out = "";
  const append = (text: string) => {
    if (!text) return;
    opts.onOutput?.(text);
    out += text;
    if (out.length > 1_048_576) out = out.slice(out.length - 1_048_576);
  };
  const drain = async (stream: ReadableStream<Uint8Array> | null | undefined) => {
    if (!stream) return;
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) append(decoder.decode(value, { stream: true }));
    }
  };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.timeout && opts.timeout > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {}
    }, opts.timeout * 1000);
  }
  const onAbort = () => {
    try {
      proc.kill();
    } catch {}
  };
  opts.signal?.addEventListener("abort", onAbort);
  try {
    await Promise.all([drain(proc.stdout as any), drain(proc.stderr as any), proc.exited]);
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
  const tail = decoder.decode();
  if (tail) append(tail);
  const code = proc.exitCode ?? 1;
  if (timedOut || opts.signal?.aborted) {
    throw new Failure(timedOut ? "Process timed out." : "Cancelled.");
  }
  if (code !== 0) throw new Failure(mapProcessError(out, code));
  return { stdout: out, exitCode: code };
}

export function runPs(script: string, timeout = 20): Promise<string> {
  return runProcess(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { timeout }
  ).then((r) => r.stdout);
}

/** Find a free TCP port on 127.0.0.1. */
export async function freePort(): Promise<number> {
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = srv.port;
  srv.stop(true);
  return port;
}

export async function portAvailable(port: number): Promise<boolean> {
  if (!(port >= 1 && port <= 65535)) return false;
  try {
    const srv = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
    srv.stop(true);
    return true;
  } catch {
    return false;
  }
}

export function nowStamp(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
