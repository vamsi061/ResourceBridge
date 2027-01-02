# ResourceBridge for Windows

ResourceBridge 0.3.1 for Windows provides Overview, RAM Cluster, SSH Connections, Storage, Downloads, Models, Inference, Integrations, Diagnostics and Settings. Download the self-contained x64 executable or ZIP from the [v0.3.1 release](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.3.1).

## Run

Run `ResourceBridge-0.3.1-windows-x64.exe` (or `ResourceBridge.exe` from the ZIP). It starts a local service on `http://127.0.0.1:47800` or the next free port and opens the UI in your default browser. Keep the console window open while you use the app. The executable includes its runtime; Bun and Node are not needed on the target PC.

For a Linux SSH worker, put `ggml-rpc-server` in `~/llama.cpp/build/bin` or its `PATH` to use **Start RPC + tunnel**.

Settings are saved in `%APPDATA%\ResourceBridge\settings.json`. Download history is in `%APPDATA%\ResourceBridge\downloads.json`. An optional Hugging Face read token is stored in `%APPDATA%\ResourceBridge\huggingface-token.txt`.

## Differences from the macOS version

- Memory is read with Windows system counters. GPU memory is part of installed RAM.
- TDrive mount checks and the macOS `Metal` readings do not exist on Windows. Storage shows local drives, network drives, SSH homes and file copies.
- llama.cpp binaries are found as `.exe` files in `%USERPROFILE%\llama.cpp\build\bin`, `C:\llama.cpp\build\bin` and `PATH`. You can set a folder in Settings.
- OpenSSH comes from the Windows OpenSSH Client or Git for Windows. `ssh-agent` or a key file is used. A new host key is accepted on first contact and saved to your known hosts file. A changed host key is refused. For a Windows worker, start the RPC process yourself, then use **Tunnel to RPC**.
- Devices are reported by llama.cpp. A CPU-only build lists `(none)` until an RPC worker is attached. Local CPU inference still works without any listed device.
- Download destinations include this PC (`%USERPROFILE%\models`), drive roots, extra folders added in Models or Settings, and enabled Linux SSH workers. Use an added folder when a drive root is not writable.
- Ollama pulls write layers directly into the selected Ollama store (`blobs` and `manifests`). No separate Ollama process is started.
- GGUF models on mapped or UNC network drives are copied to `%LOCALAPPDATA%\ResourceBridge\Models` before llama.cpp starts. The first start includes this copy; later starts reuse the cache while source path, size and modification time match. Stop inference before clearing cached files.
- Chat responses stream into the Inference page as llama.cpp generates them. This reduces the wait for the first visible text; generation throughput still depends on the selected model and llama.cpp devices.

## Build from source

Requires Bun 1.2 or newer.

```sh
cd windows
bun run build
```

The result is `dist/ResourceBridge.exe`, a self-contained x64 executable that does not need Bun or Node on the target PC. Build prerequisites and macOS instructions are in [Docs/Setup.md](../Docs/Setup.md).
