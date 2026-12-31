import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { GiB, home, runPs } from "./util";

export interface Sample {
  id: number;
  installed: number;
  available: number | null;
  diskFree: number | null;
  diskTotal: number | null;
  cpuName: string;
  gpuName: string | null;
  cores: number;
}

export function diskStats(p: string): { free: number | null; total: number | null } {
  try {
    const s: any = fs.statfsSync(p);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!isFinite(total) || total <= 0) return { free: null, total: null };
    return { free, total };
  } catch {
    return { free: null, total: null };
  }
}

let gpuCache: string | null | undefined;
export async function gpuName(): Promise<string | null> {
  if (gpuCache !== undefined) return gpuCache;
  try {
    const out = await runPs(
      "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join ', '",
      10
    );
    const name = out.trim();
    gpuCache = name.length > 0 ? name : null;
  } catch {
    gpuCache = null;
  }
  return gpuCache;
}

export function sampleLocal(gpu: string | null): Sample {
  const installed = os.totalmem();
  const avail = Math.min(installed, os.freemem());
  const disk = localStorageStats();
  const cpus = os.cpus();
  return {
    id: Date.now(),
    installed,
    available: avail >= 0 ? avail : null,
    diskFree: disk.free,
    diskTotal: disk.total,
    cpuName: cpus[0]?.model?.trim() || "Unknown",
    gpuName: gpu,
    cores: cpus.length,
  };
}

export interface Volume {
  id: string;
  name: string;
  path: string;
  fs: string;
  remote: boolean;
  writable: boolean;
  free: number | null;
  total: number | null;
}

let volumeInfoCache: Map<string, { label: string; fs: string; type: number }> = new Map();

async function refreshVolumeInfo(): Promise<void> {
  try {
    const out = await runPs(
      "Get-CimInstance Win32_LogicalDisk | ForEach-Object { $_.DeviceID + '|' + $_.DriveType + '|' + $_.FileSystem + '|' + $_.VolumeName }",
      10
    );
    const map = new Map<string, { label: string; fs: string; type: number }>();
    for (const line of out.split(/\r?\n/)) {
      const parts = line.trim().split("|");
      if (parts.length < 4) continue;
      map.set(parts[0].toUpperCase(), {
        type: Number(parts[1]) || 0,
        fs: parts[2] || "Unknown",
        label: (parts[3] || "").trim(),
      });
    }
    if (map.size > 0) volumeInfoCache = map;
  } catch {}
}

export function volumes(): Volume[] {
  const list: Volume[] = [];
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    const root = `${letter}:\\`;
    if (!fs.existsSync(root)) continue;
    const info = volumeInfoCache.get(`${letter}:`);
    const stats = diskStats(root);
    const type = info?.type ?? 3;
    const remote = type === 4;
    let writable = false;
    try {
      fs.accessSync(root, fs.constants.W_OK);
      writable = true;
    } catch {}
    const name = info?.label ? `${info.label} (${letter}:)` : `Local Disk (${letter}:)`;
    list.push({
      id: root,
      name,
      path: root,
      fs: remote ? "Network" : info?.fs || "Unknown",
      remote,
      writable,
      free: stats.free,
      total: stats.total,
    });
  }
  return list;
}

export async function scanVolumes(): Promise<Volume[]> {
  await refreshVolumeInfo();
  return volumes();
}

export function localDiskFree(): number | null {
  return localStorageStats().free;
}

/** Combined free and total space of all local (non-network) drives. */
export function localStorageStats(): { free: number | null; total: number | null } {
  const list = volumes().filter((v) => !v.remote && v.free != null && v.total != null);
  if (!list.length) return diskStats(home || "C:\\");
  return {
    free: list.reduce((a, v) => a + (v.free ?? 0), 0),
    total: list.reduce((a, v) => a + (v.total ?? 0), 0),
  };
}

export function clampGiB(v: number): number {
  return v / GiB;
}

// Used for destinations in download history: the drive root identifies a mount.
export function volumeIdentity(p: string): string | null {
  const root = path.parse(path.resolve(p)).root;
  if (!root) return null;
  const stats = diskStats(root);
  if (stats.total == null) return null;
  return `${root.toUpperCase()}#${stats.total}`;
}
