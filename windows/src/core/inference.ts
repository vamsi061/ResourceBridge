import path from "node:path";
import fs from "node:fs";
import { Failure, MiB, home, isFile, runProcess, which } from "./util";

export interface Toolchain {
  cli: string | null;
  server: string | null;
  rpc: string | null;
}

export function findToolchain(bin: string): Toolchain {
  const roots: string[] = [];
  if (bin) roots.push(bin, path.join(bin, "build", "bin"));
  else {
    roots.push(path.join(home, "llama.cpp", "build", "bin"));
    roots.push(path.join(home, "llama.cpp"));
    roots.push("C:\\llama.cpp\\build\\bin");
    roots.push("C:\\llama.cpp");
    const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    roots.push(...pathDirs);
  }
  const find = (names: string[]): string | null => {
    for (const root of roots) {
      for (const name of names) {
        for (const candidate of name.endsWith(".exe") ? [name] : [name + ".exe", name]) {
          const p = path.join(root, candidate);
          if (isFile(p)) return p;
        }
      }
    }
    return null;
  };
  return {
    cli: find(["llama-cli"]),
    server: find(["llama-server"]),
    rpc: find(["ggml-rpc-server", "rpc-server"]),
  };
}

export interface Device {
  id: string;
  label: string;
  total: number;
  free: number;
  remote: boolean;
}

/** An RPC endpoint is `host:port`. A number means a loopback tunnel port. */
export type RpcEndpoint = string | number;

export function endpointLabel(ep: RpcEndpoint): string {
  return typeof ep === "number" ? `127.0.0.1:${ep}` : ep;
}

export function rpcArguments(endpoints: RpcEndpoint[]): string[] {
  const labels = endpoints.map(endpointLabel);
  const valid = labels.every((l) => /^[A-Za-z0-9_.-]+:\d{1,5}$/.test(l) && Number(l.split(":").pop()) >= 1 && Number(l.split(":").pop()) <= 65535);
  if (new Set(labels).size !== labels.length || !valid) {
    throw new Failure("Use distinct, valid RPC endpoints.");
  }
  return labels.length === 0 ? [] : ["--rpc", labels.join(",")];
}

export function parseDevices(output: string): Device[] {
  const list: Device[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/);
    if (!m) continue;
    const total = Number(m[3]);
    const free = Number(m[4]);
    if (!(total > 0 && free <= total && isFinite(total))) continue;
    list.push({
      id: m[1],
      label: m[2],
      total: total * MiB,
      free: free * MiB,
      remote: m[1].startsWith("RPC"),
    });
  }
  return list;
}

export async function discoverDevices(tools: Toolchain, endpoints: RpcEndpoint[]): Promise<Device[]> {
  const binary = tools.cli ?? tools.server;
  // A missing llama.cpp build is an unconfigured state, not a device error.
  if (!binary) return [];
  const args = [...rpcArguments(endpoints), "--list-devices"];
  let output: string;
  try {
    output = (await runProcess(binary, args, { timeout: 35 })).stdout;
  } catch (e) {
    throw e;
  }
  const list = parseDevices(output);
  const labels = endpoints.map(endpointLabel);
  // A CPU-only build lists `(none)`. Local CPU inference still works without devices.
  if (list.length === 0 && labels.length === 0) return [];
  for (const ep of endpoints) {
    const label = endpointLabel(ep);
    if (!list.some((d) => d.remote && d.label === label)) {
      if (typeof ep === "number") {
        throw new Failure(`RPC on port ${ep} was not recognized. Check the tunnel and RPC protocol versions.`);
      }
      const port = label.split(":").pop();
      throw new Failure(
        `RPC at ${label} was not recognized. Start ggml-rpc-server with --host 0.0.0.0 --port ${port} on that device and allow the port in its firewall.`
      );
    }
  }
  return list;
}

export interface Plan {
  context: number;
  layers: number;
  port: number;
  split: string;
  batch: number | null;
}

export function defaultPlan(): Plan {
  return { context: 4096, layers: 99, port: 8080, split: "", batch: null };
}

export function ratios(plan: Plan, count: number): number[] {
  if (plan.split.trim() === "") return [];
  const fields = plan.split.split(",");
  const values = fields.map((f) => Number(f.trim()));
  if (fields.length !== count || !values.every((v) => isFinite(v) && v > 0 && v <= 100000)) {
    throw new Failure("Enter one positive split weight per selected device.");
  }
  return values;
}

export function planArguments(
  plan: Plan,
  modelPath: string,
  endpoints: RpcEndpoint[],
  devices: Device[],
  server = true
): string[] {
  const abs = /^([A-Za-z]:[\\/]|\\\\|\/)/.test(modelPath);
  if (
    !abs ||
    !(plan.context >= 128 && plan.context <= 1_048_576) ||
    !(plan.layers >= 0 && plan.layers <= 999) ||
    !(plan.port >= 1024 && plan.port <= 65535)
  ) {
    throw new Failure("Check model path, context (128–1048576), layer count and endpoint port.");
  }
  const args = rpcArguments(endpoints);
  if (endpoints.length > 0) {
    if (!endpoints.every((ep) => devices.some((d) => d.remote && d.label === endpointLabel(ep))) || !(plan.layers > 0)) {
      throw new Failure("Verify all RPC devices and enable at least one offloaded layer.");
    }
  }
  args.push("-m", modelPath);
  const weights = ratios(plan, devices.length);
  if (devices.length > 0) {
    args.push("--device", devices.map((d) => d.id).join(","), "--split-mode", "layer");
    if (weights.length > 0) args.push("--tensor-split", weights.map((w) => String(w)).join(","));
  }
  args.push("-ngl", String(plan.layers), "-c", String(plan.context), "-lv", "4");
  if (plan.batch != null) {
    if (!(plan.batch >= 1 && plan.batch <= 8192)) throw new Failure("Batch size must be between 1 and 8192.");
    args.push("-b", String(plan.batch));
  }
  if (server) {
    args.push(
      "--host", "127.0.0.1",
      "--port", String(plan.port),
      "--alias", "resourcebridge",
      "-np", "1",
      "--no-webui",
      "--cors-origins", `http://127.0.0.1:${plan.port}`
    );
  }
  return args;
}

export function quoteArgs(exe: string, args: string[]): string {
  const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  return [q(exe), ...args.map(q)].join(" ");
}

export class Metrics {
  allocations: Record<string, number> = {};
  events: string[] = [];
  speed: number | null = null;
  context: number | null = null;
  promptSpeed: number | null = null;
  kvBuffers: Record<string, number> = {};
  offload: string | null = null;
  generated = 0;
  seconds = 0;
  private remainder = "";

  get average(): number | null {
    return this.seconds > 0 ? this.generated / this.seconds : null;
  }
  get buffers(): number {
    return (
      Object.values(this.allocations).reduce((a, b) => a + b, 0) +
      Object.values(this.kvBuffers).reduce((a, b) => a + b, 0)
    );
  }
  get warnings(): string[] {
    return this.events.filter((e) => e.startsWith("Warning"));
  }

  accept(chunk: string): void {
    const lines = (this.remainder + chunk).split("\n");
    const last = lines.pop() ?? "";
    this.remainder = last.slice(-2048);
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      let m: RegExpMatchArray | null;
      if ((m = line.match(/([A-Za-z0-9_]+(?:\[127\.0\.0\.1:\d+\])?)\s+KV buffer size\s*=\s*([\d.]+) MiB/))) {
        const n = Number(m[2]);
        if (isFinite(n)) {
          this.kvBuffers[m[1]] = n * MiB;
          this.events.push(`Cache ${m[2]} MiB • ${m[1]}`);
        }
      } else if ((m = line.match(/prompt eval time\s*=.+,\s*([\d.]+) tokens per second/))) {
        this.promptSpeed = Number(m[1]);
      } else if ((m = line.match(/([A-Za-z0-9_]+(?:\[127\.0\.0\.1:\d+\])?)\s+model buffer size\s*=\s*([\d.]+) MiB/))) {
        const n = Number(m[2]);
        if (isFinite(n)) {
          this.allocations[m[1]] = n * MiB;
          this.events.push(`Allocated ${m[2]} MiB • ${m[1]}`);
        }
      } else if ((m = line.match(/\|\s+eval time\s*=.+,\s*([\d.]+) tokens per second/))) {
        const n = Number(m[1]);
        const counts = line.match(/eval time\s*=\s*([\d.]+) ms\s*\/\s*(\d+) (?:tokens|runs)/);
        if (counts) {
          const ms = Number(counts[1]);
          const count = Number(counts[2]);
          if (ms > 0) {
            this.seconds += ms / 1000;
            this.generated += count;
          }
        }
        this.speed = n;
        this.events.push(`Generation • ${m[1]} tokens/s`);
      } else if ((m = line.match(/n_ctx_slot = (\d+)/))) {
        this.context = Number(m[1]);
      } else if ((m = line.match(/offloaded (\d+)\/(\d+) layers/))) {
        this.offload = `${m[1]} of ${m[2]}`;
        this.events.push(`Offloaded ${m[1]} of ${m[2]} layers`);
      } else if (line.includes("loaded meta data")) {
        this.events.push("Read model metadata");
      } else if (line.includes("loading model tensors")) {
        this.events.push("Loading weights");
      } else if (line.includes("warming up")) {
        this.events.push("Warming up");
      } else if (line.includes("model loaded")) {
        this.events.push("Model loaded");
      } else if (line.includes("listening on http://")) {
        this.events.push("Listening on loopback");
      } else if (line.includes("protocol version mismatch")) {
        this.events.push("Warning • RPC protocol mismatch");
      }
      if (line.includes("exceeds the training context") || line.includes("possible training context overflow")) {
        this.events.push("Warning • Requested context exceeds training context");
      }
      if (this.events.length > 80) this.events.shift();
    }
  }

  verified(devices: Device[], tokens: number): boolean {
    if (!(tokens > 0 && devices.some((d) => d.remote) && devices.some((d) => !d.remote))) return false;
    return devices.every((d) => {
      for (const [key, n] of Object.entries(this.allocations)) {
        if (!(n > 0)) continue;
        if (d.remote) {
          if (key === `${d.id}[${d.label}]` || key === d.id) return true;
        } else if (key === d.id || key === d.id + "_Mapped") return true;
      }
      return false;
    });
  }
}

export interface Reply {
  text: string;
  input: number;
  output: number;
  seconds: number;
}

export class ResponsesEventStream {
  private event = "";
  private data = "";
  text = "";
  input = 0;
  output = 0;
  completed = false;

  accept(line: string): string | null {
    if (!line) return this.consume();
    if (line.startsWith(":")) return null;
    if (line.startsWith("event:")) this.event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      this.data += (this.data ? "\n" : "") + value;
    }
    return null;
  }

  finish(): string | null {
    return this.consume();
  }

  private consume(): string | null {
    if (!this.data) {
      this.event = "";
      return null;
    }
    const payload = this.data;
    this.data = "";
    const kindFromEvent = this.event;
    this.event = "";
    // [DONE] is an SSE control marker used by OpenAI-compatible servers, not JSON.
    if (payload === "[DONE]") return null;
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      throw new Failure("The server returned an unreadable streaming response.");
    }
    const kind = typeof json?.type === "string" ? json.type : kindFromEvent;
    if (kind === "response.output_text.delta" && typeof json?.delta === "string") {
      this.text += json.delta;
      return json.delta;
    }
    if (kind === "response.completed") {
      const response = json?.response ?? {};
      const usage = response.usage ?? {};
      this.input = Number(usage.input_tokens) || 0;
      this.output = Number(usage.output_tokens) || 0;
      if (!this.text && Array.isArray(response.output)) {
        this.text = response.output
          .flatMap((item: any) => (Array.isArray(item?.content) ? item.content : []))
          .map((content: any) => (typeof content?.text === "string" ? content.text : ""))
          .join("");
      }
      this.completed = true;
    } else if (kind === "response.failed" || kind === "error") {
      throw new Failure("The model could not complete the response. Check context length and server events.");
    }
    return null;
  }
}

export async function healthStatus(port: number): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { redirect: "error", signal: AbortSignal.timeout(3000) });
    let obj: any = null;
    try {
      obj = await res.json();
    } catch {}
    if (res.status === 200 && obj?.status === "ok") return { ok: true, message: "" };
    const msg = obj?.error?.message ?? obj?.message ?? obj?.status;
    return { ok: false, message: typeof msg === "string" && msg.trim() ? msg.trim().slice(0, 120) : res.status === 503 ? "Loading model" : `Waiting for health check (HTTP ${res.status})` };
  } catch {
    return { ok: false, message: "Server process is starting" };
  }
}

export async function healthy(port: number): Promise<boolean> {
  return (await healthStatus(port)).ok;
}

export async function respond(
  port: number,
  prompt: string,
  limit: number,
  onText?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<Reply> {
  if (!(port >= 1 && port <= 65535)) throw new Failure("Invalid API port.");
  const start = Date.now();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: prompt, model: "resourcebridge", max_output_tokens: limit, stream: true }),
      redirect: "error",
      signal: signal ? AbortSignal.any([AbortSignal.timeout(180000), signal]) : AbortSignal.timeout(180000),
    });
  } catch (e: any) {
    throw new Failure(`No response from llama-server. ${e?.message ?? ""}`.trim());
  }
  if (res.status !== 200) {
    throw new Failure(`No generated tokens (HTTP ${res.status}). Check /v1/responses support and context length.`);
  }
  if (!res.body) throw new Failure("The server returned no response stream.");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const stream = new ResponsesEventStream();
  const line = (value: string) => {
    const delta = stream.accept(value);
    if (delta !== null) onText?.(delta);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        let current = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (current.endsWith("\r")) current = current.slice(0, -1);
        line(current);
      }
    }
    pending += decoder.decode();
    if (pending) line(pending.endsWith("\r") ? pending.slice(0, -1) : pending);
    const delta = stream.finish();
    if (delta !== null) onText?.(delta);
  } finally {
    reader.releaseLock();
  }
  if (!stream.completed || !(stream.output > 0)) {
    throw new Failure("No generated tokens. Check /v1/responses support and context length.");
  }
  if (!stream.text) throw new Failure("The server returned no visible text. Increase the token limit or try a different model.");
  return {
    text: stream.text,
    input: stream.input,
    output: stream.output,
    seconds: (Date.now() - start) / 1000,
  };
}

export interface WorkerLimit {
  identity: string;
  free: number;
}

export interface MemorySlice {
  id: string;
  remote: boolean;
  free: number;
}

export class DeviceMemory {
  slices: MemorySlice[] = [];
  stale = false;
  constructor(
    devices: Device[],
    external: number | null,
    managed: Map<number, WorkerLimit>,
    age: number,
    localCpuFree: number | null = null,
    lanEndpoints: string[] = []
  ) {
    if (!(age >= 0 && age <= 75)) {
      this.stale = true;
      return;
    }
    const local = devices.find((d) => !d.remote);
    if (local) this.slices.push({ id: local.id, remote: false, free: local.free });
    else if (localCpuFree != null && localCpuFree > 0) {
      // CPU-only builds list no device. The CPU runs inference from available RAM.
      this.slices.push({ id: "CPU", remote: false, free: localCpuFree });
    }
    const seen = new Set<string>();
    const budget = new Map<string, number>();
    const ids = new Set<string>();
    for (const d of devices) {
      if (!d.remote || ids.has(d.id)) continue;
      ids.add(d.id);
      if (lanEndpoints.includes(d.label)) {
        // LAN workers report their own free memory. No SSH tunnel or cgroup cap applies.
        this.slices.push({ id: d.id, remote: true, free: d.free });
        continue;
      }
      const suffix = d.label.split(":").pop();
      const port = Number(suffix);
      if (d.label !== `127.0.0.1:${port}`) continue;
      if (external != null) {
        if (external !== port) continue;
        this.slices.push({ id: d.id, remote: true, free: d.free });
      } else {
        const cap = managed.get(port);
        if (!cap) continue;
        if (!budget.has(d.label)) {
          if (seen.has(cap.identity)) continue;
          seen.add(cap.identity);
          budget.set(d.label, cap.free);
        }
        const free = Math.min(d.free, Math.max(0, budget.get(d.label) ?? 0));
        budget.set(d.label, (budget.get(d.label) ?? 0) - free);
        this.slices.push({ id: d.id, remote: true, free });
      }
    }
  }
  get total(): number | null {
    return this.slices.length === 0 ? null : this.slices.reduce((a, s) => a + s.free, 0);
  }
  get local(): number | null {
    const s = this.slices.find((x) => !x.remote);
    return s ? s.free : null;
  }
  get remote(): number | null {
    const n = this.slices.filter((x) => x.remote);
    return n.length === 0 ? null : n.reduce((a, s) => a + s.free, 0);
  }
}

export interface RunEstimate {
  kv: number;
  reserve: number;
  weights: number;
  needed: number;
  verdict: string;
  remaining: number | null;
  placement: Record<string, number>;
}

export function runEstimate(
  bytes: number,
  header: { kvBytes?: number; context?: number; layers?: number },
  plan: Plan,
  memory: DeviceMemory,
  hostFree: number | null
): RunEstimate {
  const weights = bytes;
  const kv = Math.max(0, plan.context) * (header.kvBytes ?? 256 * 1024);
  const reserve = Math.max(512 * MiB, bytes * 0.12) + Math.max(0, (plan.batch ?? 512) - 512) * 128 * 1024;
  const needed = weights + kv + reserve;
  const result: RunEstimate = { kv, reserve, weights, needed, verdict: "Memory unknown", remaining: null, placement: {} };
  if (!(plan.context >= 128 && plan.context <= 1048576) || !(plan.layers >= 0 && plan.layers <= 999) || !((plan.batch ?? 512) >= 1 && (plan.batch ?? 512) <= 8192)) {
    result.verdict = "Invalid settings";
    return result;
  }
  if (header.context != null && plan.context > header.context) {
    result.verdict = "Above training context";
    return result;
  }
  const total = memory.total;
  if (total == null || total <= 0) return result;
  let split: number[];
  try {
    split = ratios(plan, memory.slices.length);
  } catch {
    result.verdict = "Check tensor split";
    return result;
  }
  const ratiosUsed = split.length === 0 ? memory.slices.map((s) => s.free) : split;
  const sum = ratiosUsed.reduce((a, b) => a + b, 0);
  const offload = plan.layers === 0 ? 0 : Math.min(1, plan.layers / Math.max(1, header.layers ?? 99));
  const cpu = weights * (1 - offload);
  let limited = false;
  memory.slices.forEach((device, i) => {
    const fraction = ratiosUsed[i] / sum;
    const chunk = weights * offload * fraction;
    result.placement[device.id] = chunk;
    if (chunk + (kv + reserve) * fraction + (device.remote ? 0 : cpu) > device.free) limited = true;
  });
  if (cpu > 0) result.placement["CPU"] = cpu;
  result.remaining = total - needed;
  if (needed > total) result.verdict = "Insufficient memory";
  else if (cpu > (hostFree ?? 0)) result.verdict = "Host RAM low";
  else if (limited) result.verdict = "Adjust split";
  else result.verdict = "May fit";
  return result;
}

export function isReadable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export { which };
