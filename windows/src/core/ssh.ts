import path from "node:path";
import fs from "node:fs";
import { Failure, ensureDir, expandHome, home, isFile, rid, runProcess, which, type RunOptions } from "./util";

export interface Worker {
  id: string;
  name: string;
  host: string;
  user: string;
  key: string;
  port: number;
  rpcPort: number;
  enabled: boolean;
  retry: boolean;
  windows: boolean;
}

export function newWorker(): Worker {
  return {
    id: rid(),
    name: "",
    host: "",
    user: "",
    key: "",
    port: 22,
    rpcPort: 50052,
    enabled: true,
    retry: false,
    windows: false,
  };
}

export function validateWorker(w: Worker): void {
  const hostOk = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}$/.test(w.host);
  const userOk = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(w.user);
  const portsOk = w.port >= 1 && w.port <= 65535 && w.rpcPort >= 1 && w.rpcPort <= 65535;
  const keyOk = w.key === "" || (path.isAbsolute(w.key) && !w.key.includes("%") && !w.key.includes("\n"));
  if (!hostOk || !userOk || !portsOk || !keyOk) {
    throw new Failure("Enter a valid host, user, ports and an absolute key file path if needed.");
  }
}

export function parseSshCommand(command: string): Worker {
  const bad = new Failure(
    "Use ssh [-p port] [-i key] user@host. Shell syntax, extra flags and remote commands are refused."
  );
  if (!/^[ a-zA-Z0-9./:_@~\\-]+$/.test(command)) throw bad;
  const pieces = command.trim().split(/ +/).filter(Boolean);
  if (pieces[0] !== "ssh" || pieces.length < 2) throw bad;
  pieces.shift();
  const worker = newWorker();
  while (pieces.length > 1) {
    const flag = pieces.shift()!;
    const value = pieces.shift()!;
    if (flag === "-p" && /^\d+$/.test(value)) {
      worker.port = Number(value);
    } else if (flag === "-i") {
      worker.key = expandHome(value);
    } else {
      throw bad;
    }
  }
  const dest = pieces[0];
  if (!dest) throw bad;
  const parts = dest.split("@");
  if (parts.length !== 2) throw bad;
  worker.user = parts[0];
  worker.host = parts[1];
  worker.name = worker.host;
  validateWorker(worker);
  return worker;
}

let sshCache: string | null = null;
function nullConfig(): string {
  // Windows OpenSSH reads the NUL device. Git's MSYS OpenSSH reads /dev/null.
  return /[\\/]git[\\/]/i.test(sshBinary()) || /msys/i.test(sshBinary()) ? "/dev/null" : "NUL";
}
export function sshBinary(): string {
  if (sshCache) return sshCache;
  const candidates = [
    path.join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe"),
    "C:\\Program Files\\OpenSSH\\ssh.exe",
    "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
    "C:\\Program Files\\Git\\bin\\ssh.exe",
  ];
  const found = which(["ssh.exe"]) || candidates.find((p) => isFile(p));
  if (!found) {
    throw new Failure("OpenSSH client not found. Install the Windows OpenSSH Client optional feature.");
  }
  sshCache = found;
  return found;
}

export const LINUX_PROBE = `
set -e
echo os=$(uname -sm)
echo id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || cat /etc/machine-id)
echo cpu=$(nproc)
awk '/MemTotal:/{print "total="$2*1024.0} /MemAvailable:/{print "free="$2*1024.0}' /proc/meminfo
echo uptime=$(cut -d. -f1 /proc/uptime)
df -Pk "$HOME" | tail -1 | awk '{print "disk="$2*1024.0;print "space="$4*1024.0}'
echo fs=$(stat -f -c %T "$HOME" 2>/dev/null)
if test -w "$HOME"; then echo write=yes; fi
echo gpu=$(if command -v nvidia-smi >/dev/null; then nvidia-smi --query-gpu=name --format=csv,noheader | head -4; else ls /dev/dri/render* 2>/dev/null; fi)
report_limit() {
  d="$1"; root="$2"
  case "$d" in *..*) d="$root";; esac
  while true; do
    if test -r "$d/$3" && test -r "$d/$4"; then echo limit=$(cat "$d/$3"),$(cat "$d/$4"); fi
    if test "$d" = "$root" || test "$d" = "$root/" || test "$d" = /; then break; fi
    d=$(dirname "$d")
  done
}
cg=$(awk -F: '$1=="0"{print $3}' /proc/self/cgroup)
report_limit "/sys/fs/cgroup$cg" /sys/fs/cgroup memory.max memory.current
cg=$(awk -F: '$2~/(^|,)memory(,|$)/{print $3}' /proc/self/cgroup)
report_limit "/sys/fs/cgroup/memory$cg" /sys/fs/cgroup/memory memory.limit_in_bytes memory.usage_in_bytes
`;

export const WINDOWS_PROBE =
  `powershell -NoProfile -NonInteractive -Command "$o=Get-CimInstance Win32_OperatingSystem; ` +
  `$d=Get-PSDrive ($HOME.Substring(0,1)); echo ('os='+$o.Caption+' '+$o.OSArchitecture);` +
  `echo ('id='+(Get-CimInstance Win32_ComputerSystemProduct).UUID);echo ('cpu='+$env:NUMBER_OF_PROCESSORS);` +
  `echo ('total='+($o.TotalVisibleMemorySize*1024));echo ('free='+($o.FreePhysicalMemory*1024));` +
  `echo ('disk='+($d.Used+$d.Free));echo ('space='+$d.Free);` +
  `echo ('uptime='+[int]((Get-Date)-$o.LastBootUpTime).TotalSeconds);` +
  `echo ('gpu='+((Get-CimInstance Win32_VideoController).Name -join ', '))"`;

export const LINUX_FILES =
  `find "$HOME/models" "$HOME/llama.cpp/models" -maxdepth 5 -type f -iname '*.gguf' -printf '%s %p\\n' 2>/dev/null | head -500`;

export const WINDOWS_FILES =
  `powershell -NoProfile -NonInteractive -Command "Get-ChildItem -Path $HOME\\models -File -Filter *.gguf -Recurse | Select-Object -First 500 | ForEach-Object {Write-Output ($_.Length.ToString() + ' ' + $_.FullName)}"`;

export type WorkerAction =
  | { kind: "probe" }
  | { kind: "files" }
  | { kind: "forward"; local: number; start: boolean }
  | { kind: "command"; remote: string };

export interface Job {
  executable: string;
  args: string[];
  display: string;
}

export function workerJob(w: Worker, action: WorkerAction): Job {
  validateWorker(w);
  // Accept-new needs the .ssh folder to save the host key.
  try {
    ensureDir(path.join(home, ".ssh"));
  } catch {}
  const args: string[] = [
    "-F", nullConfig(), "-T",
    "-o", "BatchMode=yes",
    // Accept a new host key on first contact; a changed key is still refused.
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "UpdateHostKeys=no",
    "-o", "ForwardAgent=no",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=2",
    "-o", "ExitOnForwardFailure=yes",
    "-p", String(w.port),
  ];
  if (w.key) args.push("-o", "IdentitiesOnly=yes", "-i", w.key);
  let remote: string | undefined;
  switch (action.kind) {
    case "probe":
      remote = w.windows ? WINDOWS_PROBE : LINUX_PROBE;
      break;
    case "files":
      remote = w.windows ? WINDOWS_FILES : LINUX_FILES;
      break;
    case "command":
      remote = action.remote;
      break;
    case "forward": {
      if (!(action.local >= 1024 && action.local <= 65535)) throw new Failure("Invalid forwarding port.");
      args.push("-L", `127.0.0.1:${action.local}:127.0.0.1:${w.rpcPort}`);
      if (action.start) {
        if (w.windows) throw new Failure("Start the Windows RPC process separately, then choose Tunnel.");
        // Do not use a remote terminal (-tt). RPC traffic is binary. A pty line mode can change bytes, echo them back
        // and close the tunnel on a control byte. Keep the session open with a silent sleep when the RPC server runs.
        // Reuse an RPC server that already listens on the port. Starting a second one fails to bind and closes the tunnel.
        remote =
          `p=${w.rpcPort}; ` +
          `if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q "127\\.0\\.0\\.1:$p "; then exec sleep 2147483647; fi; ` +
          `if command -v netstat >/dev/null 2>&1 && netstat -ltn 2>/dev/null | grep -q "127\\.0\\.0\\.1:$p "; then exec sleep 2147483647; fi; ` +
          `for b in ggml-rpc-server rpc-server "$HOME/llama.cpp/build/bin/ggml-rpc-server" "$HOME/llama.cpp/build/bin/rpc-server"; do ` +
          `if command -v "$b" >/dev/null 2>&1; then exec "$b" --host 127.0.0.1 --port $p; fi; done; ` +
          `echo 'rpc-server not found' >&2; exit 127`;
      } else {
        args.push("-N");
      }
      break;
    }
  }
  args.push(`${w.user}@${w.host}`);
  if (remote) args.push(remote);
  const exe = sshBinary();
  return { executable: exe, args, display: `ssh ${args.map((a) => (/['\s]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(" ")}` };
}

export function runJob(job: Job, opts: RunOptions = {}): Promise<string> {
  return runProcess(job.executable, job.args, opts).then((r) => r.stdout);
}

export interface LinkSpeed {
  /** Bytes per second from this PC to the worker. */
  up: number;
  /** Bytes per second from the worker to this PC. */
  down: number;
  date: number;
}

// Use samples large enough that the data time is well above the SSH handshake noise.
const SPEED_UPLOAD_BYTES = 8 * 1024 * 1024;
const SPEED_DOWNLOAD_BYTES = 8 * 1024 * 1024;

/** Run one short SSH command and measure its time and output bytes. */
function timedSsh(job: Job, input: Uint8Array | null, timeoutMs: number): Promise<{ ms: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn({
        cmd: [job.executable, ...job.args],
        stdin: input ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch {
      reject(new Failure("Cannot start the SSH speed test."));
      return;
    }
    let bytes = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
      finish(() => reject(new Failure("Speed test timed out.")));
    }, timeoutMs);
    (async () => {
      if (input && proc.stdin) {
        try {
          (proc.stdin as any).write(input);
          await (proc.stdin as any).end();
        } catch {}
      }
      if (proc.stdout) {
        const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
        while (true) {
          const { done: end, value } = await reader.read();
          if (end) break;
          if (value) bytes += value.length;
        }
      }
    })().catch(() => {});
    proc.exited.then((code) => {
      finish(() => {
        if (code !== 0) reject(new Failure("Speed test failed."));
        else resolve({ ms: Math.max(1, Date.now() - started), bytes });
      });
    });
  });
}

/** Approximate link speed to a Linux worker. Returns null when the test cannot run. */
export async function measureLink(w: Worker): Promise<LinkSpeed | null> {
  if (w.windows) return null;
  try {
    validateWorker(w);
    // A tiny command gives the SSH handshake time. Subtract it from the data runs.
    const base = await timedSsh(workerJob(w, { kind: "command", remote: ":" }), null, 20000);
    const upRun = await timedSsh(
      workerJob(w, { kind: "command", remote: "wc -c >/dev/null" }),
      new Uint8Array(SPEED_UPLOAD_BYTES),
      45000
    );
    const downRun = await timedSsh(
      workerJob(w, { kind: "command", remote: `dd if=/dev/zero bs=1024 count=${SPEED_DOWNLOAD_BYTES / 1024} 2>/dev/null` }),
      null,
      45000
    );
    const upSec = Math.max(0.2, (upRun.ms - base.ms) / 1000);
    const downSec = Math.max(0.2, (downRun.ms - base.ms) / 1000);
    const up = SPEED_UPLOAD_BYTES / upSec;
    const down = SPEED_DOWNLOAD_BYTES / downSec;
    if (!isFinite(up) || !isFinite(down) || up <= 0 || down <= 0) return null;
    return { up, down, date: Date.now() };
  } catch {
    return null;
  }
}

export interface HostInfo {
  id: string;
  os: string;
  cpu: string;
  gpu: string;
  fs: string;
  total: number;
  free: number;
  disk: number | null;
  space: number | null;
  uptime: number | null;
  ms: number;
  writable: boolean;
  date: number;
}

export function parseHostInfo(raw: string, ms: number): HostInfo {
  const fields: Record<string, string> = {};
  const limits: [number, number][] = [];
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key === "limit") {
      const n = value.split(",").map((s) => Number(s.trim()));
      if (n.length === 2 && n[0] >= 0 && n[1] >= 0 && isFinite(n[0]) && isFinite(n[1])) limits.push([n[0], n[1]]);
    } else {
      fields[key] = value;
    }
  }
  const t = Number(fields.total ?? "");
  const f = Number(fields.free ?? "");
  const identity = fields.id ?? "";
  if (!isFinite(t) || t <= 0 || !isFinite(f) || f < 0 || !identity) {
    throw new Failure("Missing machine identity or memory counters. This host cannot be counted safely.");
  }
  const total = Math.min(t, ...(limits.length ? limits.map((l) => l[0]) : [t]));
  const headroom = limits.length ? Math.min(...limits.map((l) => l[0] - l[1])) : f;
  const free = Math.max(0, Math.min(total, f, headroom));
  const num = (v: string | undefined) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return isFinite(n) ? n : null;
  };
  return {
    id: identity,
    os: fields.os || "Unknown",
    cpu: fields.cpu || "Unknown",
    gpu: fields.gpu || "",
    fs: fields.fs || "Unknown",
    total,
    free,
    disk: num(fields.disk),
    space: num(fields.space),
    uptime: num(fields.uptime),
    ms,
    writable: fields.write === "yes",
    date: Date.now(),
  };
}

export async function probeWorker(w: Worker): Promise<HostInfo> {
  const start = Date.now();
  const raw = await runJob(workerJob(w, { kind: "probe" }), { timeout: 23 });
  return parseHostInfo(raw, Date.now() - start);
}

export { home };
