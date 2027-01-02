import path from "node:path";
import fs from "node:fs";
import { Failure, ensureDir, errMessage, home, isFile, runProcess } from "./util";

const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
export const llamaRoot = path.join(localAppData, "ResourceBridge", "llama.cpp");

export interface InstallProgress {
  (fraction: number, message: string): void;
}

interface Asset {
  name: string;
  browser_download_url: string;
  size: number;
}

function findServer(dir: string): string | null {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = findServer(p);
        if (nested) return nested;
      } else if (entry.name.toLowerCase() === "llama-server.exe") {
        return dir;
      }
    }
  } catch {}
  return null;
}

/** Return the folder of an already installed build, if one exists. */
export function installedBinary(): string | null {
  const folder = findServer(llamaRoot);
  return folder && isFile(path.join(folder, "llama-server.exe")) ? folder : null;
}

async function pickAsset(): Promise<Asset> {
  const res = await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5", {
    headers: { "User-Agent": "ResourceBridge", Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Failure(`Could not reach the llama.cpp release list (HTTP ${res.status}).`);
  const releases: any = await res.json();
  if (!Array.isArray(releases)) throw new Failure("The llama.cpp release list is unreadable.");
  for (const release of releases) {
    const assets: Asset[] = Array.isArray(release?.assets) ? release.assets : [];
    const cpu = assets.find((a) => /^llama-.*-bin-win-cpu-x64\.zip$/i.test(a.name));
    if (cpu) return cpu;
  }
  for (const release of releases) {
    const assets: Asset[] = Array.isArray(release?.assets) ? release.assets : [];
    const x64 = assets.find((a) => /^llama-.*-bin-win-.*x64\.zip$/i.test(a.name));
    if (x64) return x64;
  }
  throw new Failure("No Windows x64 llama.cpp build was found in the latest releases.");
}

/** Download and unpack a Windows llama.cpp build. Returns the folder that holds llama-server.exe. */
export async function downloadLlama(onProgress?: InstallProgress): Promise<string> {
  onProgress?.(0, "Finding the latest llama.cpp build…");
  const asset = await pickAsset();
  ensureDir(llamaRoot);
  const zip = path.join(llamaRoot, "llama.zip");
  let res: Response;
  try {
    res = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "ResourceBridge" },
      redirect: "follow",
      signal: AbortSignal.timeout(600000),
    });
  } catch (e) {
    throw new Failure("Could not download llama.cpp: " + errMessage(e));
  }
  if (!res.ok || !res.body) throw new Failure(`Could not download llama.cpp (HTTP ${res.status}).`);
  const total = Number(res.headers.get("content-length")) || asset.size || 0;
  const out = fs.createWriteStream(zip);
  const reader = res.body.getReader();
  let received = 0;
  let last = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.length;
        out.write(value);
        const now = Date.now();
        if (now - last > 250) {
          last = now;
          const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
          onProgress?.(total ? Math.min(0.95, received / total) : 0.5, `Downloading llama.cpp ${mb(received)}${total ? " / " + mb(total) : ""} MB…`);
        }
      }
    }
  } finally {
    await new Promise<void>((resolve) => out.end(resolve));
  }
  onProgress?.(0.96, "Unpacking llama.cpp…");
  const quote = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  try {
    await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Expand-Archive -LiteralPath ${quote(zip)} -DestinationPath ${quote(llamaRoot)} -Force`,
      ],
      { timeout: 300 }
    );
  } catch (e) {
    throw new Failure("Could not unpack llama.cpp: " + errMessage(e));
  }
  try {
    fs.unlinkSync(zip);
  } catch {}
  const folder = findServer(llamaRoot);
  if (!folder) throw new Failure("The downloaded archive did not contain llama-server.exe.");
  onProgress?.(1, "llama.cpp is ready.");
  return folder;
}

/** Open a Windows folder picker and return the selected folder, or null if cancelled. */
export async function pickFolder(title: string): Promise<string | null> {
  const script =
    `Add-Type -AssemblyName System.Windows.Forms; ` +
    `$d = New-Object System.Windows.Forms.FolderBrowserDialog; ` +
    `$d.Description = '${title.replace(/'/g, "''")}'; ` +
    `if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }`;
  const { stdout } = await runProcess(
    "powershell.exe",
    ["-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-Command", script],
    { timeout: 300 }
  );
  const picked = stdout.trim();
  return picked ? picked : null;
}

