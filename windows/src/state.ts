import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Failure,
  GiB,
  MiB,
  dataDir,
  ensureDir,
  errMessage,
  freePort,
  home,
  isDir,
  isFile,
  portAvailable,
  rid,
  runProcess,
  size,
  sleep,
  which,
} from "./core/util";
import {
  type Sample,
  type Volume,
  clampGiB,
  diskStats,
  gpuName,
  localDiskFree,
  sampleLocal,
  scanVolumes,
} from "./core/monitor";
import {
  type HostInfo,
  type LinkSpeed,
  type Worker,
  LINUX_PROBE,
  measureLink,
  newWorker,
  parseSshCommand,
  probeWorker,
  validateWorker,
  workerJob,
} from "./core/ssh";
import { type Device, type Metrics as MetricsType, DeviceMemory, Metrics, type Plan, type Reply, type Toolchain, type WorkerLimit, defaultPlan, discoverDevices, findToolchain, healthStatus, healthy, isReadable, planArguments, quoteArgs, ratios, respond, runEstimate } from "./core/inference";
import { type Model, estimateModel, remoteModels, scanCatalog } from "./core/models";
import { type LanWorker, newLanWorker, scanLanHosts, validateLanWorker } from "./core/lan";
import { prepareModel } from "./core/modelCache";
import { downloadLlama, installedBinary, pickFolder } from "./core/llamaInstall";
import {
  Cancelled,
  type DownloadRecord,
  type DownloadState,
  type ModelSource,
  type Place,
  type Variant,
  TokenVault,
  activeOllamaRoot,
  checkPlaceSpace,
  copyFileResumable,
  loadHistory,
  lookupVariants,
  makeLocalPlace,
  makeWorkerPlace,
  newRecord,
  ollamaStoreRoot,
  partialPath,
  recordLog,
  recordProgress,
  runDownload,
  saveHistory,
  validatePlace,
  workingStates,
} from "./core/downloads";

export interface Preferences {
  workers: Worker[];
  lan: LanWorker[];
  plan: Plan;
  bin: string;
  folders: string[];
  groups: Record<string, string[]>;
  interval: number;
}

const prefsFile = path.join(dataDir, "settings.json");

function defaultPrefs(): Preferences {
  return { workers: [], lan: [], plan: defaultPlan(), bin: "", folders: [], groups: {}, interval: 3 };
}

function loadLan(raw: any): LanWorker[] {
  if (!Array.isArray(raw)) return [];
  const list: LanWorker[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const w = newLanWorker(String(item.host ?? ""), Number(item.rpcPort) || 50052, String(item.name ?? ""));
    if (typeof item.id === "string" && item.id) w.id = item.id;
    w.enabled = item.enabled !== false;
    try {
      validateLanWorker(w);
      list.push(w);
    } catch {
      // Skip invalid saved entries instead of breaking the whole settings file.
    }
  }
  return list;
}

function loadPrefs(): Preferences {
  try {
    if (!fs.existsSync(prefsFile)) return defaultPrefs();
    const raw = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
    const d = defaultPrefs();
    return {
      workers: Array.isArray(raw.workers) ? raw.workers : [],
      lan: loadLan(raw.lan),
      plan: { ...d.plan, ...(raw.plan || {}) },
      bin: typeof raw.bin === "string" ? raw.bin : "",
      folders: Array.isArray(raw.folders) ? raw.folders : [],
      groups: raw.groups && typeof raw.groups === "object" ? raw.groups : {},
      interval: [1, 3, 5, 10].includes(raw.interval) ? raw.interval : 3,
    };
  } catch {
    return defaultPrefs();
  }
}

interface Tunnel {
  proc: ReturnType<typeof Bun.spawn>;
  child: { kill: () => void };
  port: number;
  start: boolean;
  output: string;
}

interface Session {
  proc: ReturnType<typeof Bun.spawn>;
  plan: Plan;
  devices: Device[];
  name: string;
  started: number;
  healthy: boolean;
  metrics: Metrics;
  slowNote?: string;
}

/** Upload speed below this value makes remote weight loading very slow. */
const SLOW_UPLOAD = 2 * MiB;

function fmtSpeed(bytesPerSecond: number): string {
  return `${size(bytesPerSecond)}/s`;
}

function fmtWait(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "a long time";
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} seconds`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  return `${(seconds / 3600).toFixed(1)} hours`;
}

export class Workspace {
  prefs: Preferences = defaultPrefs();
  notice = "";
  busy = 0;
  samples: Sample[] = [];
  private gpu: string | null = null;

  hosts: Record<string, HostInfo> = {};
  links: Record<string, LinkSpeed> = {};
  private linksTesting = new Set<string>();
  lanScan: { active: boolean; progress: number; found: any[]; error: string } = {
    active: false,
    progress: 0,
    found: [],
    error: "",
  };
  private lanToken = "";
  failures: Record<string, string> = {};
  probing = new Set<string>();
  tunnels: Record<string, Tunnel> = {};
  ports: Record<string, number> = {};
  wanted: Record<string, boolean> = {};
  nextRetry: Record<string, number> = {};

  volumes: Volume[] = [];
  private lastStorageScan = 0;
  private storageScanning = false;

  devices: Device[] = [];
  deviceError = "";
  checkedAt: number | null = null;
  discovering = false;
  llamaSetup: { active: boolean; progress: number; message: string; error: string } = { active: false, progress: 0, message: "", error: "" };
  private llamaAttempted = false;
  private discovery = rid();
  external: number | null = null;
  excluded = new Set<string>();
  version = "";

  catalog: Model[] = [];
  remoteModels: Record<string, Model[]> = {};
  selectedId: string | null = null;
  scanning = false;

  session: Session | null = null;
  preparingModel = false;
  stagingProgress = 0;
  private stageAbort: AbortController | null = null;
  activePlan: Plan = defaultPlan();
  activeDevices: Device[] = [];
  activeName = "";
  healthy = false;
  healthMessage = "";
  serverStarted: number | null = null;
  sessionError: string | null = null;
  began: number | null = null;
  stopped: number | null = null;
  before: number | null = null;
  after: number | null = null;
  resident: number | null = null;
  peak: number | null = null;
  sessionMemory: DeviceMemory = new DeviceMemory([], null, new Map(), 0);
  metrics = new Metrics();
  chat: string[] = [];
  reply: Reply | null = null;
  sending = false;
  private chatAbort: AbortController | null = null;

  jobs: DownloadRecord[] = [];
  runningId: string | null = null;
  rate: number | null = null;
  transferWarning = "";
  showForm = false;
  managedRoot: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressTick = 0;
  private lastProgressBytes = 0;
  private historyEnabled = true;
  private runAbort: AbortController | null = null;
  private requestedState: DownloadState | null = null;

  copyState: { active: boolean; fraction: number; source: string; target: string } = {
    active: false,
    fraction: 0,
    source: "",
    target: "",
  };
  private copyAbort: AbortController | null = null;

  private savePrefsTimer: ReturnType<typeof setTimeout> | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopping = false;

  constructor() {
    ensureDir(dataDir);
    this.prefs = loadPrefs();
    try {
      this.jobs = loadHistory();
    } catch {
      this.transferWarning = "Download history could not be read. The original file was preserved.";
      this.jobs = [];
    }
    this.samples = [sampleLocal(null)];
  }

  private savePrefs(): void {
    if (this.savePrefsTimer) clearTimeout(this.savePrefsTimer);
    this.savePrefsTimer = setTimeout(() => {
      try {
        ensureDir(dataDir);
        fs.writeFileSync(prefsFile, JSON.stringify(this.prefs, null, 2));
      } catch (e) {
        this.notice = "Preferences could not be saved. " + errMessage(e);
      }
    }, 150);
  }

  async start(): Promise<void> {
    this.gpu = await gpuName();
    this.samples.push(sampleLocal(this.gpu));
    this.refresh();
    this.timers.push(
      setInterval(async () => {
        if (this.stopping) return;
        this.samples.push(sampleLocal(this.gpu));
        if (this.samples.length > 60) this.samples.shift();
        this.maintain();
      }, Math.max(1, this.prefs.interval) * 1000)
    );
    // Storage scan runs in the background. Scanning every 12 seconds is enough.
    this.timers.push(
      setInterval(() => {
        if (this.stopping) return;
        if (Date.now() - this.lastStorageScan > (this.runningId ? 3000 : 12000)) this.scanStorage();
      }, 3000)
    );
    try {
      this.managedRoot = await activeOllamaRoot();
    } catch {}
  }

  stopAll(): void {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.runningId) this.cancelDownload(this.runningId, true);
    this.stopServer();
    for (const t of Object.values(this.tunnels)) {
      try {
        t.child.kill();
      } catch {}
    }
    this.tunnels = {};
    this.savePrefs();
    try {
      saveHistory(this.jobs);
    } catch {}
  }

  refresh(): void {
    if (!this.session) this.discover();
    this.scanStorage();
    this.index();
    for (const w of this.prefs.workers) {
      if (this.hosts[w.id]) this.probe(w.id);
    }
  }

  // ---------- Workers ----------
  worker(id: string): Worker | undefined {
    return this.prefs.workers.find((w) => w.id === id);
  }

  get uniqueWorkers(): Worker[] {
    const seen = new Set<string>();
    return this.prefs.workers.filter((w) => {
      if (!w.enabled) return false;
      const info = this.hosts[w.id];
      if (!info) return false;
      if (seen.has(info.id)) return false;
      seen.add(info.id);
      return true;
    });
  }

  get remoteFree(): number | null {
    const list = this.uniqueWorkers;
    if (!list.length) return null;
    return list.reduce((a, w) => a + (this.hosts[w.id]?.free ?? 0), 0);
  }
  get nominal(): number | null {
    const list = this.uniqueWorkers;
    if (!list.length) return null;
    return list.reduce((a, w) => a + (this.hosts[w.id]?.total ?? 0), 0);
  }

  saveWorker(input: any): void {
    const w: Worker = {
      id: typeof input.id === "string" && input.id ? input.id : newWorker().id,
      name: String(input.name ?? "").trim(),
      host: String(input.host ?? "").trim(),
      user: String(input.user ?? "").trim(),
      key: String(input.key ?? "").trim(),
      port: Number(input.port) || 22,
      rpcPort: Number(input.rpcPort) || 50052,
      enabled: input.enabled !== false,
      retry: !!input.retry,
      windows: !!input.windows,
    };
    validateWorker(w);
    if (!w.name) w.name = w.host;
    const i = this.prefs.workers.findIndex((x) => x.id === w.id);
    if (i >= 0) {
      this.disconnect(w.id);
      this.prefs.workers[i] = w;
    } else {
      this.prefs.workers.push(w);
    }
    this.savePrefs();
    this.probe(w.id);
  }

  parseCommand(command: string): Worker {
    return parseSshCommand(command);
  }

  /** Save a worker from an SSH command or form fields, then connect and test it at once. */
  connect(input: any): void {
    let w: Worker;
    if (typeof input?.command === "string" && input.command.trim()) {
      w = parseSshCommand(input.command);
    } else {
      const raw = input?.worker ?? {};
      w = {
        id: typeof raw.id === "string" && raw.id ? raw.id : newWorker().id,
        name: String(raw.name ?? "").trim(),
        host: String(raw.host ?? "").trim(),
        user: String(raw.user ?? "").trim(),
        key: String(raw.key ?? "").trim(),
        port: Number(raw.port) || 22,
        rpcPort: Number(raw.rpcPort) || 50052,
        enabled: raw.enabled !== false,
        retry: !!raw.retry,
        windows: !!raw.windows,
      };
      validateWorker(w);
      if (!w.name) w.name = w.host;
    }
    const existing = this.prefs.workers.find(
      (x) => x.host === w.host && x.user === w.user && x.port === w.port
    );
    if (existing) {
      w = {
        ...existing,
        ...w,
        id: existing.id,
        name: w.name || existing.name,
        rpcPort: w.rpcPort || existing.rpcPort,
        enabled: true,
        retry: true,
      };
    } else {
      w.retry = true;
    }
    validateWorker(w);
    if (existing) {
      this.disconnect(existing.id);
      const i = this.prefs.workers.findIndex((x) => x.id === existing.id);
      this.prefs.workers[i] = w;
    } else {
      this.prefs.workers.push(w);
    }
    this.savePrefs();
    this.notice = `Connecting to ${w.name} and testing the connection…`;
    this.probe(w.id, !w.windows);
    if (!w.windows) this.testLink(w.id);
  }

  /** Measure the link speed to a worker. A failed test is not fatal: it only skips the speed warning. */
  async testLink(id: string): Promise<void> {
    const w = this.worker(id);
    if (!w || !w.enabled || w.windows || this.linksTesting.has(id)) return;
    this.linksTesting.add(id);
    this.busy++;
    try {
      const speed = await measureLink(w);
      if (!speed || !this.prefs.workers.some((x) => x.id === id)) return;
      this.links[id] = speed;
      if (speed.up < SLOW_UPLOAD) {
        this.notice = `Slow link to ${w.name}: upload is ${fmtSpeed(speed.up)}. Loading a model on this worker can take a long time.`;
      }
    } catch {
      // The speed test is optional. Never block the connection for it.
    } finally {
      this.linksTesting.delete(id);
      this.busy--;
    }
  }

  private slowWorker(): { worker: Worker; speed: LinkSpeed } | null {
    for (const w of this.prefs.workers) {
      if (!w.enabled || this.excluded.has(w.id) || this.ports[w.id] == null) continue;
      const speed = this.links[w.id];
      if (speed && speed.up > 0 && speed.up < SLOW_UPLOAD) return { worker: w, speed };
    }
    return null;
  }

  removeWorker(id: string): void {
    this.disconnect(id);
    this.prefs.workers = this.prefs.workers.filter((w) => w.id !== id);
    delete this.remoteModels[id];
    delete this.links[id];
    this.savePrefs();
  }

  // ---------- LAN workers ----------
  addLan(input: any): void {
    const host = String(input?.host ?? "").trim();
    const rpcPort = Number(input?.rpcPort) || 50052;
    const name = String(input?.name ?? "").trim();
    const w = newLanWorker(host, rpcPort, name);
    validateLanWorker(w);
    if (this.prefs.lan.some((x) => x.host === w.host && x.rpcPort === w.rpcPort)) {
      throw new Failure("This LAN device is already in the list.");
    }
    this.prefs.lan.push(w);
    this.savePrefs();
    this.discover();
  }

  removeLan(id: string): void {
    this.prefs.lan = this.prefs.lan.filter((w) => w.id !== id);
    this.excluded.delete(id);
    this.savePrefs();
    this.discover();
  }

  setLanEnabled(id: string, enabled: boolean): void {
    const w = this.prefs.lan.find((x) => x.id === id);
    if (!w) return;
    w.enabled = enabled;
    this.savePrefs();
    this.discover();
  }

  /** Scan the local network for devices with an open RPC port and verify each one with llama.cpp. */
  scanLan(port = 50052): void {
    if (this.lanScan.active) return;
    const tools = this.tools;
    if (!tools.cli && !tools.server) {
      this.lanScan = { active: false, progress: 0, found: [], error: "llama.cpp is not set up. Choose a build in Settings first." };
      return;
    }
    this.lanScan = { active: true, progress: 0, found: [], error: "" };
    const token = rid();
    this.lanToken = token;
    scanLanHosts(port, (done, total) => {
      if (this.lanToken !== token) return;
      this.lanScan.progress = total ? Math.round((done / total) * 100) : 100;
    })
      .then(async (hosts) => {
        if (this.lanToken !== token) return;
        const found: any[] = [];
        for (const h of hosts) {
          if (this.lanToken !== token) return;
          const endpoint = `${h.host}:${port}`;
          try {
            const list = await discoverDevices(tools, [endpoint]);
            const dev = list.find((d) => d.remote && d.label === endpoint);
            found.push({
              host: h.host,
              rpcPort: port,
              ok: !!dev,
              total: dev?.total ?? 0,
              free: dev?.free ?? 0,
              error: dev ? "" : "Port is open but llama.cpp RPC did not answer.",
            });
          } catch (e) {
            found.push({ host: h.host, rpcPort: port, ok: false, total: 0, free: 0, error: errMessage(e) });
          }
        }
        if (this.lanToken !== token) return;
        if (found.length === 0) {
          this.lanScan = {
            active: false,
            progress: 100,
            found: [],
            error:
              "No LAN device found. On the other device run: ggml-rpc-server --host 0.0.0.0 --port 50052 and allow the port in its firewall. Then add its IP address below.",
          };
        } else {
          this.lanScan = { active: false, progress: 100, found, error: "" };
        }
      })
      .catch((e) => {
        if (this.lanToken !== token) return;
        this.lanScan = { active: false, progress: 0, found: [], error: errMessage(e) };
      });
  }

  setWorkerEnabled(id: string, enabled: boolean): void {
    const w = this.worker(id);
    if (!w) return;
    w.enabled = enabled;
    if (!enabled) this.disconnect(id);
    this.savePrefs();
    this.discover();
  }

  probe(id: string, thenStart?: boolean): void {
    const w = this.worker(id);
    if (!w || !w.enabled || this.probing.has(id)) return;
    this.probing.add(id);
    this.busy++;
    probeWorker(w)
      .then((info) => {
        if (!this.prefs.workers.some((x) => x.id === id)) return;
        this.hosts[id] = info;
        // A tunnel drop is not fixed by a good host probe. Keep that message until the tunnel is open again.
        if (this.tunnels[id] || this.wanted[id] === undefined) delete this.failures[id];
        if (thenStart !== undefined) this.forward(id, thenStart);
      })
      .catch((e) => {
        delete this.hosts[id];
        this.failures[id] = errMessage(e);
        if (this.notice.startsWith("Connecting")) this.notice = "";
      })
      .finally(() => {
        this.probing.delete(id);
        this.busy--;
      });
  }

  forward(id: string, start: boolean): void {
    const w = this.worker(id);
    if (!w || !w.enabled || this.tunnels[id]) return;
    const info = this.hosts[id];
    if (!info) return;
    if (Object.keys(this.tunnels).some((k) => this.hosts[k]?.id === info.id)) {
      this.failures[id] = "Duplicate machine. A tunnel already exists.";
      return;
    }
    freePort()
      .then((port) => {
        const job = workerJob(w, { kind: "forward", local: port, start });
        const proc = Bun.spawn({
          cmd: [job.executable, ...job.args],
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const tunnel: Tunnel = { proc, child: proc, port, start, output: "" };
        this.tunnels[id] = tunnel;
        this.wanted[id] = start;
        delete this.failures[id];
        const drain = async (stream: ReadableStream<Uint8Array> | null | undefined) => {
          if (!stream) return;
          const reader = stream.getReader();
          const dec = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              tunnel.output += dec.decode(value, { stream: true });
              if (tunnel.output.length > 20000) tunnel.output = tunnel.output.slice(-20000);
            }
          }
        };
        drain(proc.stdout as any);
        drain(proc.stderr as any);
        setTimeout(() => {
          if (this.tunnels[id] !== tunnel) return;
          this.ports[id] = port;
          this.notice = `Connected to ${w.name}. Checking RPC devices…`;
          this.discover();
          // The remote RPC server may need a moment to start. Retry once if no device answered.
          setTimeout(() => {
            if (this.tunnels[id] !== tunnel) return;
            if (this.devices.length === 0) this.discover();
          }, 5000);
        }, 2000);
        proc.exited.then((code) => {
          if (this.tunnels[id] !== tunnel) return;
          delete this.tunnels[id];
          delete this.ports[id];
          delete this.hosts[id];
          const reason = tunnel.output.trim()
            ? tunnel.output.trim().split(/\r?\n/).slice(-3).join(" ")
            : `SSH connection closed (exit ${code}).`;
          this.failures[id] = reason;
          this.nextRetry[id] = Date.now() + 30000;
          if (this.notice.startsWith("Connecting") || this.notice.startsWith("Connected")) this.notice = "";
          this.discover();
        });
      })
      .catch((e) => {
        this.failures[id] = errMessage(e);
      });
  }

  disconnect(id: string): void {
    delete this.wanted[id];
    delete this.nextRetry[id];
    const tunnel = this.tunnels[id];
    delete this.tunnels[id];
    delete this.ports[id];
    try {
      tunnel?.child.kill();
    } catch {}
    delete this.hosts[id];
    delete this.failures[id];
    delete this.remoteModels[id];
    this.discover();
  }

  maintain(): void {
    if (this.session) {
      try {
        const pid = this.session.proc.pid;
        const out = Bun.spawnSync({
          cmd: [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64`,
          ],
        });
        const n = Number(out.stdout.toString().trim());
        if (isFinite(n) && n > 0) {
          this.resident = n;
          this.peak = Math.max(this.peak ?? 0, n);
        }
      } catch {}
    }
    if (!this.session && !this.discovering && this.checkedAt && Date.now() - this.checkedAt > 25000) {
      this.discover(true);
    }
    for (const w of this.prefs.workers) {
      if (!w.enabled) continue;
      const h = this.hosts[w.id];
      if (h && Date.now() - h.date > 60000) this.probe(w.id);
      if (w.retry && this.wanted[w.id] !== undefined && !this.tunnels[w.id]) {
        const next = this.nextRetry[w.id];
        if (next && next < Date.now()) {
          this.nextRetry[w.id] = Date.now() + 60000;
          this.probe(w.id, this.wanted[w.id]);
        }
      }
    }
  }

  // ---------- Devices ----------
  get tools(): Toolchain {
    return findToolchain(this.prefs.bin);
  }

  get selectedPorts(): number[] {
    if (this.external != null) return [this.external];
    const list: number[] = [];
    for (const w of this.prefs.workers) {
      if (!this.excluded.has(w.id) && w.enabled && this.ports[w.id] != null) list.push(this.ports[w.id]);
    }
    return list;
  }
  get selectedLanEndpoints(): string[] {
    if (this.external != null) return [];
    const list: string[] = [];
    for (const w of this.prefs.lan) {
      if (!this.excluded.has(w.id) && w.enabled) list.push(`${w.host}:${w.rpcPort}`);
    }
    return list;
  }
  /** All RPC endpoints in use: local tunnel ports plus direct LAN addresses. */
  get selectedEndpoints(): (string | number)[] {
    return [...this.selectedPorts, ...this.selectedLanEndpoints];
  }
  get rpcDevices(): Device[] {
    return this.devices.filter((d) => d.remote);
  }
  get rpcFree(): number | null {
    const list = this.rpcDevices;
    return list.length ? list.reduce((a, d) => a + d.free, 0) : null;
  }

  discover(preserve = false): void {
    const token = rid();
    this.discovery = token;
    if (!preserve) this.devices = [];
    this.deviceError = "";
    const tools = this.tools;
    if (!tools.cli && !tools.server) {
      // No llama.cpp build. Use one the app already downloaded, or download it now.
      const installed = installedBinary();
      if (installed) {
        this.prefs.bin = installed;
        this.savePrefs();
        this.discover(preserve);
        return;
      }
      if (!this.prefs.bin && !this.llamaAttempted) this.installLlama();
      this.checkedAt = Date.now();
      this.discovering = false;
      return;
    }
    this.discovering = true;
    const ports = this.selectedEndpoints;
    discoverDevices(tools, ports)
      .then(async (list) => {
        if (this.discovery !== token) return;
        this.devices = list;
        this.checkedAt = Date.now();
        if (this.notice.startsWith("Connected") && list.some((d) => d.remote)) {
          this.notice = "Connection test passed. RPC device recognized.";
        }
        const binary = tools.cli ?? tools.server;
        if (binary) {
          try {
            const out = await runProcess(binary, ["--version"], { timeout: 8 });
            if (this.discovery === token) {
              const line = out.stdout.split(/\r?\n/).find((l) => l.includes("version:"));
              this.version = line?.trim() ?? "";
            }
          } catch {}
        }
      })
      .catch((e) => {
        if (this.discovery === token) {
          this.devices = [];
          this.checkedAt = Date.now();
          this.deviceError = errMessage(e);
        }
      })
      .finally(() => {
        if (this.discovery === token) this.discovering = false;
      });
  }

  attachExternal(port: number): void {
    if (!(port >= 1 && port <= 65535)) throw new Failure("Enter a valid port.");
    this.external = port;
    this.discover();
  }
  detachExternal(): void {
    this.external = null;
    this.discover();
  }
  setExcluded(id: string, on: boolean): void {
    if (on) this.excluded.add(id);
    else this.excluded.delete(id);
    this.discover();
  }
  saveGroup(name: string): void {
    const key = name.trim();
    if (!key) throw new Failure("Enter a cluster name.");
    const selected = this.prefs.workers.map((w) => w.id).filter((id) => !this.excluded.has(id));
    this.prefs.groups[key] = selected;
    this.savePrefs();
  }
  loadGroup(name: string): void {
    const ids = new Set(this.prefs.groups[name] ?? []);
    this.excluded = new Set(this.prefs.workers.map((w) => w.id).filter((id) => !ids.has(id)));
    this.discover();
  }
  setPlan(plan: Partial<Plan>): void {
    this.prefs.plan = { ...this.prefs.plan, ...plan };
    // Validate numeric fields early.
    if (!(this.prefs.plan.context >= 128 && this.prefs.plan.context <= 1048576)) throw new Failure("Context must be between 128 and 1048576.");
    if (!(this.prefs.plan.layers >= 0 && this.prefs.plan.layers <= 999)) throw new Failure("Layers must be between 0 and 999.");
    if (!(this.prefs.plan.port >= 1024 && this.prefs.plan.port <= 65535)) throw new Failure("Port must be between 1024 and 65535.");
    this.savePrefs();
  }
  installLlama(force = false): void {
    if (this.llamaSetup.active) return;
    if (force) this.llamaAttempted = false;
    this.llamaAttempted = true;
    this.llamaSetup = { active: true, progress: 0, message: "Finding the latest llama.cpp build…", error: "" };
    downloadLlama((fraction, message) => {
      if (this.llamaSetup.active) {
        this.llamaSetup.progress = fraction;
        this.llamaSetup.message = message;
      }
    })
      .then((folder) => {
        this.prefs.bin = folder;
        this.savePrefs();
        this.llamaSetup = { active: false, progress: 1, message: "llama.cpp is ready.", error: "" };
        this.discover();
      })
      .catch((e) => {
        this.llamaSetup = { active: false, progress: 0, message: "", error: errMessage(e) };
      });
  }

  async chooseLlamaFolder(): Promise<void> {
    const folder = await pickFolder("Select the llama.cpp folder that has llama-server.exe");
    if (!folder) return;
    const tools = findToolchain(folder);
    if (!tools.cli && !tools.server) {
      throw new Failure("No llama-server.exe or llama-cli.exe is in that folder.");
    }
    this.llamaSetup = { active: false, progress: 1, message: "", error: "" };
    this.prefs.bin = folder;
    this.savePrefs();
    this.discover();
  }

  setPrefs(patch: any): void {
    if (patch.interval != null && [1, 3, 5, 10].includes(Number(patch.interval))) {
      this.prefs.interval = Number(patch.interval);
      this.savePrefs();
    }
    if (patch.bin != null) {
      this.prefs.bin = String(patch.bin);
      this.savePrefs();
      this.discover();
    }
  }

  // ---------- Storage ----------
  scanStorage(): void {
    if (this.storageScanning) return;
    this.storageScanning = true;
    this.lastStorageScan = Date.now();
    scanVolumes()
      .then((v) => {
        this.volumes = v;
      })
      .catch(() => {})
      .finally(() => {
        this.storageScanning = false;
      });
  }

  copyFile(source: string, target: string): void {
    if (this.copyState.active) throw new Failure("A copy is already running.");
    source = source.trim().replace(/^"|"$/g, "");
    target = target.trim().replace(/^"|"$/g, "");
    if (!source || !target) throw new Failure("Enter a source file and a destination folder.");
    if (!isFile(source)) throw new Failure("The source file was not found.");
    if (!isDir(target)) throw new Failure("The destination folder was not found.");
    this.copyState = { active: true, fraction: 0, source, target };
    const abort = new AbortController();
    this.copyAbort = abort;
    copyFileResumable(
      source,
      target,
      (f) => {
        this.copyState.fraction = f;
      },
      abort.signal
    )
      .then(() => {
        this.notice = "Copy verified and finalized.";
      })
      .catch((e) => {
        this.notice =
          e instanceof Cancelled
            ? "Paused. Choose the same source and folder to resume."
            : errMessage(e);
      })
      .finally(() => {
        this.copyState.active = false;
        this.copyAbort = null;
        this.scanStorage();
      });
  }
  pauseCopy(): void {
    this.copyAbort?.abort();
  }

  // ---------- Models ----------
  get models(): Model[] {
    const remote = this.prefs.workers.filter((w) => w.enabled).flatMap((w) => this.remoteModels[w.id] ?? []);
    return [...this.catalog, ...remote];
  }
  get selected(): Model | null {
    if (!this.selectedId) return null;
    return this.models.find((m) => m.id === this.selectedId) ?? null;
  }
  selectModel(id: string | null): void {
    this.selectedId = id;
  }

  index(): void {
    if (this.scanning) return;
    this.scanning = true;
    this.busy++;
    const roots = ["models", path.join("llama.cpp", "models"), "colibri-models", path.join(".cache", "llama.cpp")].map((p) =>
      path.join(home, p)
    );
    const extra = this.prefs.folders.slice();
    const stores = [path.join(home, ".ollama", "models")];
    for (const j of this.jobs) {
      if (j.source === "Ollama" && j.status === "Completed" && !j.target.ssh) {
        try {
          const root = ollamaStoreRoot(j.target);
          if (isDir(root) && !stores.includes(root)) stores.push(root);
        } catch {}
      }
    }
    scanCatalog([...roots, ...extra], stores)
      .then((items) => {
        this.catalog = items;
      })
      .catch((e) => {
        this.notice = errMessage(e);
      })
      .finally(() => {
        this.scanning = false;
        this.busy--;
      });
  }

  indexSSH(workerId: string): void {
    const w = this.worker(workerId);
    if (!w) return;
    this.busy++;
    remoteModels(w)
      .then((list) => {
        this.remoteModels[workerId] = list;
        this.notice = `${list.length} GGUF files found on ${w.name}`;
      })
      .catch((e) => {
        this.notice = errMessage(e);
      })
      .finally(() => {
        this.busy--;
      });
  }

  addFolder(folder: string): void {
    const p = folder.trim().replace(/^"|"$/g, "");
    if (!p) throw new Failure("Enter a folder path.");
    if (!isDir(p)) throw new Failure("Folder not found: " + p);
    const abs = path.resolve(p);
    if (!this.prefs.folders.includes(abs)) {
      this.prefs.folders.push(abs);
      this.savePrefs();
      this.index();
    }
  }
  removeFolder(folder: string): void {
    this.prefs.folders = this.prefs.folders.filter((f) => f !== folder);
    this.savePrefs();
    this.index();
  }

  reveal(target: string): void {
    try {
      const p = path.resolve(target);
      if (isFile(p)) Bun.spawn({ cmd: ["explorer.exe", `/select,${p}`], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      else Bun.spawn({ cmd: ["explorer.exe", p], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    } catch {}
  }

  // ---------- Inference ----------
  get reading(): DeviceMemory {
    const map = new Map<number, WorkerLimit>();
    for (const [id, port] of Object.entries(this.ports)) {
      const info = this.hosts[id];
      if (info && Date.now() - info.date < 85000 && this.selectedPorts.includes(port)) {
        map.set(port, { identity: info.id, free: info.free });
      }
    }
    const age = this.checkedAt != null ? Math.max(0, (Date.now() - this.checkedAt) / 1000) : Infinity;
    const last = this.samples[this.samples.length - 1];
    return new DeviceMemory(this.devices, this.external, map, age, last?.available ?? os.freemem(), this.selectedLanEndpoints);
  }
  get remainingNow(): number | null {
    if (!this.session || this.before == null || this.metrics.buffers <= 0) return null;
    return Math.max(0, this.before - this.metrics.buffers);
  }
  get activeMemory(): number | null {
    return this.session ? this.remainingNow : this.reading.total;
  }
  get baseURL(): string {
    const port = this.session ? this.activePlan.port : this.prefs.plan.port;
    return `http://127.0.0.1:${port}/v1`;
  }
  get verified(): boolean {
    return this.metrics.verified(this.activeDevices, this.reply?.output ?? 0);
  }

  async startServer(): Promise<void> {
    if (this.session || this.preparingModel) throw new Failure("A server is already running or preparing. Stop it first.");
    const model = this.selected;
    if (!model || model.problem || model.remote || !isReadable(model.path)) {
      throw new Failure("Choose a readable model in Models.");
    }
    if (this.selectedEndpoints.length > 0 && this.deviceError) throw new Failure(this.deviceError);
    if (model.staging && model.bytes + 256 * MiB > (localDiskFree() ?? 0)) {
      throw new Failure("Insufficient local staging space for network weights.");
    }
    const tools = this.tools;
    if (!tools.server) throw new Failure("llama.cpp is not set up. Open Settings and choose the folder that has llama-server.exe.");
    if (!(await portAvailable(this.prefs.plan.port))) {
      throw new Failure(`Port ${this.prefs.plan.port} is in use. Select another port.`);
    }
    if (model.staging) {
      const controller = new AbortController();
      this.stageAbort = controller;
      this.preparingModel = true;
      this.stagingProgress = 0;
      this.activeName = model.name;
      this.notice = "Copying model to the local cache…";
      try {
        const cachedPath = await prepareModel(model.path, model.bytes, controller.signal, (fraction) => {
          if (this.stageAbort === controller) this.stagingProgress = fraction;
        });
        if (this.stageAbort !== controller || controller.signal.aborted) return;
        const current = this.selected;
        if (!current || current.id !== model.id) throw new Failure("The selected model changed during preparation. Select it again and start the server.");
        this.stageAbort = null;
        this.preparingModel = false;
        this.stagingProgress = 1;
        await this.launchServer(current, cachedPath);
      } catch (e) {
        if (this.stageAbort === controller) {
          this.stageAbort = null;
          this.preparingModel = false;
          this.stagingProgress = 0;
          this.notice = errMessage(e);
        }
      }
      return;
    }
    await this.launchServer(model, model.path);
  }

  private async launchServer(model: Model, modelPath: string): Promise<void> {
    if (this.session) throw new Failure("A server is already running. Stop it first.");
    const tools = this.tools;
    if (!tools.server) throw new Failure("llama.cpp is not set up. Open Settings and choose the folder that has llama-server.exe.");
    if (!(await portAvailable(this.prefs.plan.port))) throw new Failure(`Port ${this.prefs.plan.port} is in use. Select another port.`);
    const args = planArguments(this.prefs.plan, modelPath, this.selectedEndpoints, this.devices, true);
    const reading = this.reading;
    if (this.selectedEndpoints.length > 0 && reading.slices.filter((s) => s.remote).length !== this.rpcDevices.length) {
      throw new Failure("A worker is stale or duplicated. Refresh RAM Cluster first.");
    }
    this.sessionMemory = reading;
    this.before = reading.total;
    this.after = null;
    this.peak = null;
    this.resident = null;
    this.began = Date.now();
    this.stopped = null;
    this.sessionError = null;
    this.serverStarted = Date.now();
    this.metrics = new Metrics();
    this.chat = [];
    this.reply = null;
    this.healthy = false;
    this.healthMessage = "";
    this.notice = "";
    this.activePlan = { ...this.prefs.plan };
    this.activeDevices = [...this.devices];
    this.activeName = model.name;

    // Warn before a long wait when weights must cross a slow worker uplink.
    let slowNote = "";
    const slow = this.slowWorker();
    if (slow) {
      const seconds = model.bytes / Math.max(1, slow.speed.up);
      slowNote = `Upload to ${slow.worker.name} is slow (${fmtSpeed(slow.speed.up)}). Loading weights may take about ${fmtWait(seconds)}.`;
      this.notice = slowNote;
    }

    const proc = Bun.spawn({
      cmd: [tools.server, ...args],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env } as Record<string, string>,
    });
    const session: Session = {
      proc,
      plan: this.activePlan,
      devices: [...this.devices],
      name: model.name,
      started: Date.now(),
      healthy: false,
      metrics: this.metrics,
      slowNote,
    };
    this.session = session;

    const read = async (stream: ReadableStream<Uint8Array> | null | undefined) => {
      if (!stream) return;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          if (this.session === session) {
            session.metrics.accept(dec.decode(value, { stream: true }));
            this.metrics = session.metrics;
          }
        }
      }
    };
    read(proc.stdout as any);
    read(proc.stderr as any);

    proc.exited.then((code) => {
      if (this.session !== session) return;
      if (!this.sessionError) {
        const msg = `llama-server stopped (exit ${code}). Check the filtered events and settings.`;
        this.sessionError = msg;
        this.notice = msg;
      }
      this.stopServer();
    });

    const poll = async () => {
      while (this.session === session) {
        const h = await healthStatus(session.plan.port);
        if (this.session !== session) return;
        const ok = h.ok;
        this.healthy = ok;
        this.healthMessage = ok ? "" : session.slowNote ? `${h.message}. ${session.slowNote}` : h.message;
        session.healthy = ok;
        if (ok && this.after == null) this.after = this.remainingNow;
        await sleep(ok ? 5000 : 2000);
      }
    };
    poll();
  }

  stopServer(): void {
    const session = this.session;
    if (!session && !this.preparingModel) return;
    this.stageAbort?.abort();
    this.stageAbort = null;
    this.preparingModel = false;
    this.stagingProgress = 0;
    if (session) {
      this.stopped = Date.now();
      try {
        session.proc.kill();
      } catch {}
    }
    this.session = null;
    this.serverStarted = null;
    this.healthy = false;
    this.healthMessage = "";
    this.chatAbort?.abort();
    this.chatAbort = null;
    this.sending = false;
  }

  copyCliCommand(): string {
    const model = this.selected;
    const cli = this.tools.cli;
    if (!model || !cli) throw new Failure("Choose a readable model and a llama.cpp build first.");
    const args = planArguments(this.prefs.plan, model.path, this.selectedEndpoints, this.devices, false);
    return quoteArgs(cli, args);
  }

  async send(prompt: string, benchmark = false): Promise<void> {
    if (this.sending || !this.session || !this.healthy || !prompt) return;
    const session = this.session;
    this.sending = true;
    this.chat.push("You  ·  " + prompt);
    const responseIndex = this.chat.push("Model  ·  ") - 1;
    const controller = new AbortController();
    this.chatAbort?.abort();
    this.chatAbort = controller;
    try {
      const r = await respond(
        session.plan.port,
        prompt,
        benchmark ? 16 : 128,
        (delta) => {
          if (this.session === session && this.chat[responseIndex]?.startsWith("Model  ·  ")) this.chat[responseIndex] += delta;
        },
        controller.signal,
      );
      if (this.session !== session) return;
      this.sessionError = null;
      this.reply = r;
      if (this.chat[responseIndex]?.startsWith("Model  ·  ")) this.chat[responseIndex] = "Model  ·  " + r.text;
    } catch (e) {
      if (this.session === session) {
        this.notice = errMessage(e);
        this.sessionError = this.notice;
        this.chat.push("Error  ·  " + this.notice);
      }
    } finally {
      if (this.chatAbort === controller) this.chatAbort = null;
      if (this.session === session) this.sending = false;
      if (this.chat.length > 200) this.chat = this.chat.slice(-200);
    }
  }

  clearChat(): void {
    this.chat = [];
    this.reply = null;
    this.sessionError = null;
  }

  // ---------- Downloads ----------
  saveJobs(): void {
    if (!this.historyEnabled) return;
    try {
      saveHistory(this.jobs);
    } catch {
      this.transferWarning = "Download history could not be saved. Check free space.";
    }
  }

  addJob(source: ModelSource, variant: Variant, target: Place, stage: Place | null, authenticated: boolean): void {
    if (
      this.jobs.some(
        (j) =>
          j.target.path === target.path &&
          j.target.ssh === target.ssh &&
          j.variant.id === variant.id &&
          !["Cancelled", "Failed", "Completed", "Destination disconnected"].includes(j.status)
      )
    ) {
      this.transferWarning = "This variant is already in the queue.";
      return;
    }
    const job = newRecord(source, variant, target, stage, authenticated);
    recordLog(job, "Queued for " + job.target.name);
    this.jobs.unshift(job);
    this.saveJobs();
    this.pump();
  }

  cancelDownload(id: string, pause = false): void {
    if (this.runningId === id) {
      this.requestedState = pause ? "Paused" : "Cancelled";
      this.runAbort?.abort();
      return;
    }
    const j = this.jobs.find((x) => x.id === id);
    if (j) {
      j.status = pause ? "Paused" : "Cancelled";
      recordLog(j, j.status);
      this.saveJobs();
    }
  }

  retryDownload(id: string, verify = false): void {
    const j = this.jobs.find((x) => x.id === id);
    if (!j || this.runningId === id) return;
    j.status = "Queued";
    j.error = null;
    if (verify) {
      j.status = "Queued";
      (j as any).__verify = true;
    }
    this.saveJobs();
    this.pump();
  }

  private pump(): void {
    if (this.stopping || this.runningId) return;
    const job = [...this.jobs].reverse().find((j) => j.status === "Queued");
    if (!job) return;
    const verify = !!(job as any).__verify;
    delete (job as any).__verify;
    this.runningId = job.id;
    const abort = new AbortController();
    this.runAbort = abort;
    this.requestedState = null;
    this.lastProgressBytes = job.received;
    this.lastProgressTick = Date.now();
    this.rate = null;
    job.status = "Checking compatibility";
    this.saveJobs();
    let lastSave = 0;
    const onEvent = (e: any) => {
      if (this.runningId !== job.id) return;
      if (e.type === "state") {
        job.status = e.status;
        recordLog(job, e.text);
        this.lastProgressTick = Date.now();
        this.lastProgressBytes = job.received;
        this.rate = null;
      } else if (e.type === "progress") {
        const now = Date.now();
        const dt = (now - this.lastProgressTick) / 1000;
        if (dt >= 0.3 || e.received < this.lastProgressBytes) {
          const next = (e.received - this.lastProgressBytes) / Math.max(dt, 0.001);
          this.rate = next > 0 ? (this.rate != null ? this.rate * 0.6 + next * 0.4 : next) : null;
          this.lastProgressTick = now;
          this.lastProgressBytes = e.received;
        }
        job.received = e.received;
        job.count = e.count;
      } else if (e.type === "staged") {
        job.stageBytes = e.bytes;
      } else if (e.type === "hash") {
        job.verifiedHashes[e.name] = e.hash;
        recordLog(job, "SHA-256 • " + e.hash.slice(0, 16) + "…");
      }
      if (Date.now() - lastSave > 1000) {
        lastSave = Date.now();
        this.saveJobs();
      }
    };
    runDownload({ ...job, variant: job.variant }, this.prefs.workers, verify, onEvent, abort.signal)
      .then(() => {
        job.status = "Completed";
        job.error = null;
        job.received = job.variant.bytes;
        job.count = job.variant.files.length;
        recordLog(job, "Completed");
        if (!job.target.ssh) {
          const p = job.target.path;
          if (job.source !== "Ollama" && !this.prefs.folders.includes(p) && path.resolve(p).toLowerCase() !== path.resolve(home, "models").toLowerCase()) {
            this.prefs.folders.push(p);
            this.savePrefs();
          }
          this.index();
        } else if (job.target.ssh) {
          this.indexSSH(job.target.ssh);
        }
      })
      .catch((e) => {
        let message: string;
        if (e instanceof Cancelled) {
          message = "";
        } else {
          message = errMessage(e);
        }
        if (this.requestedState && e instanceof Cancelled) {
          job.status = this.requestedState;
          job.error = null;
        } else {
          job.status = e instanceof Cancelled ? "Cancelled" : "Failed";
          job.error = message || null;
        }
        recordLog(job, job.error ?? job.status);
      })
      .finally(() => {
        this.saveJobs();
        this.rate = null;
        this.runningId = null;
        this.runAbort = null;
        this.requestedState = null;
        this.scanStorage();
        this.pump();
      });
  }

  async lookup(source: ModelSource, query: string, token: string | null): Promise<Variant[]> {
    if (!query.trim()) throw new Failure("Enter a model name or URL.");
    try {
      return await lookupVariants(query, source, token);
    } catch (e) {
      if (e instanceof Failure) throw e;
      throw new Failure("Could not retrieve metadata. Check the source and network connection. " + errMessage(e));
    }
  }

  targets(): any[] {
    const list: any[] = [];
    const modelsDir = path.join(home, "models");
    try {
      ensureDir(modelsDir);
    } catch {}
    list.push({
      id: "local:" + modelsDir,
      name: "This PC",
      path: modelsDir,
      ssh: null,
      hostID: null,
      kind: "local",
      connected: true,
      free: diskStats(modelsDir).free,
    });
    for (const v of this.volumes) {
      if (path.resolve(v.path).toLowerCase() === path.resolve(home).toLowerCase().replace(/\\$/, "").toLowerCase()) continue;
      list.push({
        id: "local:" + v.path,
        name: v.name,
        path: v.path,
        ssh: null,
        hostID: null,
        kind: "volume",
        connected: true,
        free: v.free,
      });
    }
    for (const f of this.prefs.folders) {
      if (!isDir(f) || list.some((t) => t.path.toLowerCase() === f.toLowerCase())) continue;
      list.push({
        id: "folder:" + f,
        name: f + " • Folder",
        path: f,
        ssh: null,
        hostID: null,
        kind: "folder",
        connected: true,
        free: diskStats(f).free,
      });
    }
    for (const w of this.uniqueWorkers) {
      if (w.windows) continue;
      const info = this.hosts[w.id]!;
      list.push({
        id: "ssh:" + w.id,
        name: w.name + " • SSH",
        path: "~/models",
        ssh: w.id,
        hostID: info.id,
        kind: "ssh",
        connected: true,
        free: info.space,
      });
    }
    return list;
  }

  downloadTargets(): any[] {
    return this.targets();
  }

  // ---------- Diagnostics ----------
  issues(): any[] {
    const list: any[] = [];
    const s = this.samples[this.samples.length - 1];
    const push = (title: string, why: string, evidence: string, fix: string, page: string) =>
      list.push({ title, why, evidence, fix, page });
    if (s) {
      if (s.diskFree != null && s.diskFree < 8 * GiB) {
        push("Local storage is low", "Large model copies can exhaust staging space.", size(s.diskFree) + " free • warning below 8 GiB", "Choose a smaller model or another local volume.", "Storage");
      }
      if (s.available != null && s.available < GiB) {
        push("Low available RAM", "Active workloads may be competing for memory.", size(s.available) + " estimated available", "Reduce context length or stop unused workloads.", "RAM Cluster");
      }
    }
    for (const w of this.prefs.workers) {
      const failure = this.failures[w.id];
      if (failure) {
        push("SSH • " + w.name, "The last probe or connection ended unexpectedly.", failure, "Verify network access, host key and worker status, then retry.", "SSH Connections");
      }
      if (this.hosts[w.id] && !this.uniqueWorkers.includes(w)) {
        push("Duplicate machine", "Two profiles returned the same identity.", w.name + " excluded from RAM totals", "Use only one tunnel per physical host.", "SSH Connections");
      }
      const speed = this.links[w.id];
      if (speed && speed.up > 0 && speed.up < SLOW_UPLOAD && this.ports[w.id] != null) {
        push(
          "Slow worker link",
          `Upload to ${w.name} is slow (${fmtSpeed(speed.up)}). Model weights sent to this worker can take hours to load.`,
          `Upload ${fmtSpeed(speed.up)} • download ${fmtSpeed(speed.down)}`,
          "Use a worker with a fast uplink (LAN or VPS), or use a smaller local model.",
          "RAM Cluster"
        );
      }
    }
    if (this.serverStarted && !this.healthy && Date.now() - this.serverStarted > 90000) {
      push("Server not ready", "Slow transfers, unavailable workers or incompatible weights may delay loading.", this.metrics.events.slice(-1)[0] ?? "No healthy response within 90 seconds.", "Inspect loading events and check SSH connections.", "Inference");
    }
    const tools = this.tools;
    if (!tools.server && (tools.cli || this.prefs.bin)) {
      push("No server executable", "The llama.cpp build may be incomplete.", "llama-server.exe missing", "Choose a trusted binary folder.", "Settings");
    }
    if (this.deviceError) {
      push("Device discovery failed", "Check the tunnel, RPC protocol and build flags.", this.deviceError, "Use matching binaries built with GGML_RPC enabled.", "RAM Cluster");
    }
    if (!this.session && this.checkedAt != null && this.deviceError === "") {
      // Port check is cheap enough to do only when issues are requested.
    }
    for (const m of this.models) {
      if (m.problem) {
        push("Incomplete model • " + m.name, "The file is unavailable, truncated or unsupported.", m.problem, "Verify the original model or finish its download.", "Models");
      }
    }
    const sel = this.selected;
    if (sel) {
      const est = estimateModel(sel, this.prefs.plan.context, this.activeMemory, s?.diskFree ?? null);
      if (est.verdict !== "May fit") {
        push("Model compatibility", "The plan may exceed available resources.", est.verdict + " • " + size(est.needed) + " estimated", "Adjust the cluster, context length or storage.", "Models");
      }
    }
    if (!this.session && this.checkedAt != null) {
      const port = this.prefs.plan.port;
      if (!(port >= 1024 && port <= 65535)) {
        push("API port unavailable", "The configured port is invalid.", String(port), "Change the API port before starting.", "Inference");
      }
    }
    return list;
  }

  localTools(): any[] {
    const result: any[] = [];
    for (const tool of ["codex", "ollama", "opencode", "omniroute"]) {
      result.push({ name: tool, path: which([tool + ".exe", tool + ".cmd", tool + ".bat"]) || "Not found in PATH" });
    }
    return result;
  }

  // ---------- Snapshot ----------
  snapshot(): any {
    const s = this.samples[this.samples.length - 1] ?? sampleLocal(this.gpu);
    const hosted: any = {};
    for (const [id, h] of Object.entries(this.hosts)) hosted[id] = h;
    const reading = this.session ? this.sessionMemory : this.reading;
    const activeMemory = this.activeMemory;
    const selected = this.selected;
    const selectionEstimate = selected
      ? estimateModel(selected, this.prefs.plan.context, activeMemory, s.diskFree)
      : null;
    const planEstimate = selected ? runEstimate(selected.bytes, selected.header, this.prefs.plan, reading, s.available) : null;
    const tools = this.tools;
    return {
      prefs: {
        workers: this.prefs.workers,
        lan: this.prefs.lan,
        plan: this.prefs.plan,
        bin: this.prefs.bin,
        folders: this.prefs.folders,
        groups: this.prefs.groups,
        interval: this.prefs.interval,
      },
      notice: this.notice,
      busy: this.busy,
      sample: s,
      samples: this.samples.map((x) => ({ t: x.id, used: x.available != null ? x.installed - x.available : null, free: x.available, total: x.installed })),
      hosts: hosted,
      failures: this.failures,
      probing: [...this.probing],
      links: this.links,
      linksTesting: [...this.linksTesting],
      tunnelIds: Object.keys(this.tunnels),
      ports: this.ports,
      uniqueWorkerIds: this.uniqueWorkers.map((w) => w.id),
      remoteFree: this.remoteFree,
      nominal: this.nominal,
      volumes: this.volumes,
      devices: this.devices,
      deviceError: this.deviceError,
      checkedAt: this.checkedAt,
      discovering: this.discovering,
      external: this.external,
      excluded: [...this.excluded],
      version: this.version,
      selectedPorts: this.selectedPorts,
      selectedEndpoints: this.selectedEndpoints,
      lanScan: this.lanScan,
      rpcDevices: this.rpcDevices,
      rpcFree: this.rpcFree,
      catalog: this.catalog,
      remoteModels: this.remoteModels,
      models: this.models,
      selectedId: this.selectedId,
      selectionEstimate,
      planEstimate,
      scanning: this.scanning,
      memory: {
        total: reading.total,
        local: reading.local,
        remote: reading.remote,
        stale: reading.stale,
        slices: reading.slices,
      },
      activeMemory,
      remoteMemory: reading.remote,
      localMemory: reading.local,
      session: this.session
        ? {
            activeName: this.activeName,
            port: this.activePlan.port,
            started: this.serverStarted,
            devices: this.activeDevices.map((d) => d.id),
            plan: this.activePlan,
          }
        : null,
      preparingModel: this.preparingModel,
      stagingProgress: this.stagingProgress,
      healthy: this.healthy,
      healthMessage: this.healthMessage,
      baseURL: this.baseURL,
      activeDevices: this.activeDevices,
      activeName: this.activeName,
      activePlan: this.activePlan,
      sessionError: this.sessionError,
      began: this.began,
      stopped: this.stopped,
      before: this.before,
      after: this.after,
      resident: this.resident,
      peak: this.peak,
      remainingNow: this.remainingNow,
      metrics: {
        allocations: this.metrics.allocations,
        kvBuffers: this.metrics.kvBuffers,
        events: this.metrics.events,
        speed: this.metrics.speed,
        promptSpeed: this.metrics.promptSpeed,
        average: this.metrics.average,
        context: this.metrics.context,
        offload: this.metrics.offload,
        buffers: this.metrics.buffers,
        warnings: this.metrics.warnings,
      },
      verified: this.verified,
      chat: this.chat,
      reply: this.reply,
      sending: this.sending,
      tools: { cli: tools.cli, server: tools.server, rpc: tools.rpc },
      llamaSetup: this.llamaSetup,
      jobs: this.jobs,
      runningId: this.runningId,
      rate: this.rate,
      transferWarning: this.transferWarning,
      copyState: this.copyState,
      targets: this.targets(),
      tokenSaved: TokenVault.has(),
      managedRoot: this.managedRoot,
      issues: this.issues(),
      localTools: this.localTools(),
      home,
      paths: {
        models: path.join(home, "models"),
        ollama: path.join(home, ".ollama", "models"),
      },
    };
  }
}

export { LINUX_PROBE, ratios, partialPath, validatePlace, checkPlaceSpace, makeLocalPlace, makeWorkerPlace };
