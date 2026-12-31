# ResourceBridge for Windows

This is the Windows version of ResourceBridge 0.2.0. It keeps the same pages and features as the macOS app: Overview, RAM Cluster, SSH Connections, Storage, Downloads, Models, Inference, Integrations, Diagnostics and Settings.

## Run

Double-click `ResourceBridge.exe`. It starts a local service on `http://127.0.0.1:47800` (or the next free port) and opens the UI in your default browser. The window title is `ResourceBridge`. Keep the console window open while you use the app.

Settings are saved in `%APPDATA%\ResourceBridge\settings.json`. Download history is in `%APPDATA%\ResourceBridge\downloads.json`. An optional Hugging Face read token is stored in `%APPDATA%\ResourceBridge\huggingface-token.txt`.

## Differences from the macOS version

- Memory is read with Windows system counters. GPU memory is part of installed RAM.
- TDrive mount checks and the macOS `Metal` readings do not exist on Windows. Storage shows local drives, network drives, SSH homes and file copies.
- llama.cpp binaries are found as `.exe` files in `%USERPROFILE%\llama.cpp\build\bin`, `C:\llama.cpp\build\bin` and `PATH`. You can set a folder in Settings.
- OpenSSH comes from the Windows OpenSSH Client. `ssh-agent` or a key file is used. For a Windows worker, start the RPC process yourself, then use **Tunnel to RPC**.
- Ollama pulls write layers directly into the selected Ollama store (`blobs` and `manifests`). No separate Ollama process is started.

## Build from source

Requires Bun 1.2 or newer.

```sh
cd windows
bun build src/server.ts --compile --target=bun-windows-x64 --outfile dist/ResourceBridge.exe
```

The result is one self-contained executable. It does not need Bun or Node on the target PC.
