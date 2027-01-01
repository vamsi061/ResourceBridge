import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { Failure } from "./util";

interface Source {
  path: string;
  size: number;
  modified: number;
}

function cacheRoot(): string {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "ResourceBridge", "Models");
}

function sourcesFor(filePath: string, expectedBytes: number): { sources: Source[]; key: string } {
  const primary = path.resolve(filePath);
  const split = path.basename(primary).match(/-(\d{5})-of-(\d{5})\.gguf$/i);
  let paths = [primary];
  if (split?.[1] === "00001") {
    const count = Number(split[2]);
    if (count > 512) throw new Failure("The split model has too many files to stage safely.");
    if (count > 1) {
      const prefix = path.basename(primary).slice(0, split.index);
      paths = Array.from({ length: count }, (_, i) => path.join(path.dirname(primary), `${prefix}-${String(i + 1).padStart(5, "0")}-of-${String(count).padStart(5, "0")}.gguf`));
    }
  }
  let sources: Source[];
  try {
    sources = paths.map((sourcePath) => {
      const stat = fs.statSync(sourcePath);
      if (!stat.isFile() || stat.size <= 0) throw new Error("invalid source");
      return { path: sourcePath, size: stat.size, modified: stat.mtimeMs };
    });
  } catch {
    throw new Failure("A model file is unavailable. Scan Models and try again.");
  }
  if (Math.abs(sources.reduce((sum, source) => sum + source.size, 0) - expectedBytes) >= 1) {
    throw new Failure("Model files changed after the scan. Scan Models and try again.");
  }
  const manifest = sources.map((source) => `${source.path}\n${source.size}\n${source.modified}`).join("\n");
  return { sources, key: createHash("sha256").update(manifest).digest("hex") };
}

export async function prepareModel(
  filePath: string,
  expectedBytes: number,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const { sources, key } = sourcesFor(filePath, expectedBytes);
  const folder = path.join(cacheRoot(), key);
  await fs.promises.mkdir(folder, { recursive: true });
  const total = Math.max(1, sources.reduce((sum, source) => sum + source.size, 0));
  let complete = 0;
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);

  for (const source of sources) {
    signal.throwIfAborted();
    const target = path.join(folder, path.basename(source.path));
    try {
      if ((await fs.promises.stat(target)).size === source.size) {
        complete += source.size;
        onProgress(complete / total);
        continue;
      }
    } catch {}

    const temporary = path.join(folder, `.${path.basename(source.path)}.${randomUUID()}.partial`);
    let input: FileHandle | null = null;
    let output: FileHandle | null = null;
    try {
      input = await fs.promises.open(source.path, "r");
      output = await fs.promises.open(temporary, "wx", 0o600);
      let copied = 0;
      while (true) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(buffer, 0, buffer.length, copied);
        if (!bytesRead) break;
        await output.write(buffer.subarray(0, bytesRead));
        copied += bytesRead;
        onProgress((complete + copied) / total);
      }
      await output.sync();
      await input.close();
      await output.close();
      input = null;
      output = null;
      const after = await fs.promises.stat(source.path);
      if (copied !== source.size || after.size !== source.size || after.mtimeMs !== source.modified || (await fs.promises.stat(temporary)).size !== source.size) {
        throw new Failure("A model file changed during staging. Scan Models and try again.");
      }
      await fs.promises.rm(target, { force: true });
      await fs.promises.rename(temporary, target);
      complete += source.size;
    } finally {
      await input?.close().catch(() => {});
      await output?.close().catch(() => {});
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }
  }
  onProgress(1);
  return path.join(folder, path.basename(filePath));
}
