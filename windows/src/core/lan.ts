import os from "node:os";
import { Socket } from "node:net";
import { Failure, rid } from "./util";

export interface LanWorker {
  id: string;
  name: string;
  host: string;
  rpcPort: number;
  enabled: boolean;
}

export function newLanWorker(host: string, rpcPort = 50052, name = ""): LanWorker {
  return { id: rid(), name: name.trim() || host, host: host.trim(), rpcPort, enabled: true };
}

export function validateLanWorker(w: LanWorker): void {
  const hostOk = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/.test(w.host);
  const portOk = w.rpcPort >= 1 && w.rpcPort <= 65535;
  if (!hostOk || !portOk) {
    throw new Failure("Enter a valid LAN host name or IP address and an RPC port between 1 and 65535.");
  }
}

/** Local IPv4 hosts to probe. Each interface is limited to its own /24 so a scan stays short. */
export function lanTargets(ownPort: number): { host: string; iface: string }[] {
  const out: { host: string; iface: string }[] = [];
  const seen = new Set<string>();
  let ifaces: ReturnType<typeof os.networkInterfaces>;
  try {
    ifaces = os.networkInterfaces();
  } catch {
    return out;
  }
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      const parts = info.address.split(".").map(Number);
      if (parts.length !== 4 || parts.some((n) => !(n >= 0 && n <= 255))) continue;
      const prefix = parts.slice(0, 3);
      for (let i = 1; i <= 254; i++) {
        const host = [...prefix, i].join(".");
        if (host === info.address || seen.has(host)) continue;
        seen.add(host);
        out.push({ host, iface: name });
      }
    }
  }
  return out;
}

function portOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    try {
      socket.connect(port, host);
    } catch {
      done(false);
    }
  });
}

/** Find hosts on the local network with an open TCP RPC port. */
export async function scanLanHosts(
  port: number,
  onProgress?: (done: number, total: number) => void
): Promise<{ host: string; iface: string }[]> {
  if (!(port >= 1 && port <= 65535)) throw new Failure("Enter a valid LAN RPC port.");
  const targets = lanTargets(port);
  const found: { host: string; iface: string }[] = [];
  let index = 0;
  let done = 0;
  const worker = async () => {
    while (index < targets.length) {
      const target = targets[index++];
      if (await portOpen(target.host, port, 350)) found.push(target);
      done++;
      onProgress?.(done, targets.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, Math.max(1, targets.length)) }, worker));
  return found.sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }));
}
