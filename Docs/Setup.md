# Setup

## macOS

Download the arm64 DMG or ZIP from the [v0.3.1 release](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.3.1). Compare the download with `SHA256SUMS.txt`; for example, run `shasum -a 256 ResourceBridge-0.3.1-arm64.dmg`. Open the disk image and drag the app to Applications. The archive is an alternative to the disk image.

This build carries an ad hoc signature. It has no Developer ID or notarization ticket. If macOS blocks it, review the source and build locally. Keep Gatekeeper enabled.

### Build from source

Install Apple’s command line developer tools or Xcode with a current macOS SDK and Swift 6. The package uses Swift 5 language mode. No third-party Swift packages are required.

```sh
git clone https://github.com/vamsi061/ResourceBridge.git
cd ResourceBridge
git checkout v0.3.1
Scripts/build-app.sh
open dist/ResourceBridge.app
```

The build script compiles a small server adapter and a native icon, constructs an app bundle and verifies its local signature. Use `Scripts/build-app.sh debug` for a debug app. Running the Swift package directly omits the bundle adapter and icon.

## Windows

Download `ResourceBridge-0.3.1-windows-x64.exe` or its ZIP from the [v0.3.1 release](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.3.1). Verify the SHA-256 in PowerShell with `Get-FileHash .\ResourceBridge-0.3.1-windows-x64.exe -Algorithm SHA256`. Run the executable; it starts the local service and opens the UI in your default browser. Keep its console window open while using the app. The release is a standalone x64 executable and does not require Bun or Node.

To build from source, install Bun 1.2 or newer, then run:

```powershell
cd windows
bun run build
```

The executable is written to `windows\dist\ResourceBridge.exe`. Windows OpenSSH must be installed for SSH workers. A new host key is accepted on first contact and saved to your known hosts file. A changed host key is refused.

## Connect a worker

Use a private, trusted machine. Verify its SSH host key through a separate trusted channel. Unlock your SSH identity in the agent. The app uses noninteractive OpenSSH with strict host checks and ignores user SSH config files. On Windows, a new host key is accepted on first contact; a changed key is refused. Enter a real hostname or address and port. ProxyJump and config aliases are outside this release.

```sh
ssh -p 2222 user@worker.example
```

Paste that form into **SSH Connections → Add worker** and choose **Parse**. Review the fields, choose Linux or Windows and save. A profile stores the key path only. **Probe** measures the round trip including authentication and commands. **Tunnel to RPC** connects to an existing remote service. **Start RPC + tunnel** runs a foreground Linux binary on remote loopback. Disconnect closes the app’s SSH process. Confirm shutdown on the remote machine if a worker was started through SSH.

Use the same [llama.cpp RPC build](https://github.com/ggml-org/llama.cpp/tree/master/tools/rpc) on both ends. Enable `GGML_RPC` when building. Keep the server bound to `127.0.0.1`. A remote Windows host needs OpenSSH, PowerShell and an already-running RPC process. For an existing local forward, enter its local port in RAM Cluster and select **Attach & verify**. External attachment is exclusive of app-managed ports. Detach leaves the original tunnel running.

Select workers to make a cluster and save the selection under a name. Loading a selection changes eligible members. Connect each chosen worker and confirm the device list before starting. A split such as `1,1` gives two devices equal relative weights. Backend rounding and tensor placement can produce unequal allocations.

## llama.cpp and models

On macOS, Settings checks `~/llama.cpp/build/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. On Windows, it checks `%USERPROFILE%\llama.cpp\build\bin`, `C:\llama.cpp\build\bin` and `PATH`. You can explicitly choose another trusted binary folder. A standalone `llama-server` or `llama-server.exe` is preferred. The macOS bundled helper can run a compatible `libllama-server-impl.dylib` when the executable is missing. Use a matching standalone server if your ABI differs.

Models scans standard local folders, Ollama manifests and mounted storage. On macOS this includes TDrive. On Windows it includes local, mapped and UNC network folders. Add extra directories with the folder picker. Scan SSH to list files under the worker’s models directory. To run remote weights, make them readable through a mounted path or copy them locally. RPC transports computation and tensors, not arbitrary remote paths.

Choose a model and start the server on a free loopback port. The Inference model picker starts the server when you choose a model. Start with a modest context. Test with **Benchmark**, then review the filtered server events, context use and buffer allocations. Only a successful response with reported model buffers on each selected device qualifies as verified. The prompt tester streams output from independent requests. Stop the server before changing devices.

Models on mounted or network storage are copied to a local cache before llama.cpp starts: `~/Library/Caches/ResourceBridge/Models` on macOS and `%LOCALAPPDATA%\ResourceBridge\Models` on Windows. The first start includes the copy; subsequent starts can reuse it while the source path, size and modification time match. Leave enough local free space for the model plus the reserve shown by ResourceBridge. Stop inference before removing cached files.

## TDrive integration

Open TDrive, mount the provider and refresh Storage. ResourceBridge checks the actual filesystem beneath `~/Library/Caches/TDrive/mounts/mount-*/Mac`. An empty directory left by a previous mount is insufficient. The checker examines `~/.ollama-tdrive/models/blobs`. A proposed target must be an existing readable `Mac/ollama/models/blobs` directory.

Pause Ollama activity before changing links. Review the current and proposed destinations. Confirmation rechecks the filesystem and symlink, exchanges the links atomically and verifies the result. The old link remains next to the current one as `.blobs-backup-<UUID>`. Keep this backup until you have verified your models. No weights move. If the target changes, refresh and review again.

The TDrive link repair is macOS-specific. On Windows, add the TDrive or other network folder in Models; ResourceBridge stages model weights locally before starting llama.cpp.

## Download models

Open **Downloads → Download Model**. Paste a Hugging Face repository or file URL, an Ollama model name, or a stable direct HTTPS URL ending in `.gguf` or `.safetensors`. Hugging Face variants are resolved against a repository commit and incomplete split sets are hidden. A private repository needs a read token saved in Keychain; the token is only sent to Hugging Face and is not written to the download history.

Choose a final directory on this Mac, a mounted volume such as TDrive, or an enabled Linux SSH worker. An optional local staging directory lets you fetch to local storage before copying to a mounted destination. Keep the displayed staging reserve available. The queue runs one transfer at a time. It checks the destination before writing, reports progress, verifies published hashes where available, and calculates SHA-256 for every completed file. A file with an existing name is verified when a trusted digest exists; completed files are not overwritten. A partial HTTP download resumes only when the source provides a safe range validator. Queue state is restored after relaunch, where you can review the destination and resume.

The Ollama source creates an isolated Ollama process that uses the chosen store. It does not change the model root of an existing Ollama server. The app checks the resulting local manifest and every layer digest. Ollama’s own managed pull is not resumable through ResourceBridge.

Remote GGUF downloads stream to the worker’s `~/models` directory over the selected SSH profile. The worker file is checked by byte count and SHA-256 before it is published. Ollama registry pulls currently require a mounted destination and use a mounted Ollama store.

TDrive and WebDAV quotas can be unknown. Some providers reject atomic rename, so ResourceBridge uses an exclusive final-file create, copies the verified partial and rechecks the final digest. If a write or remount check fails, the partial is retained for review. Capacity marked Unknown means the provider supplies no reliable quota.

## Codex CLI

Open Integrations after starting the server. Copy the displayed TOML and review it alongside your existing configuration. To test without editing your usual configuration, put the snippet in a separate empty directory as `config.toml` and point `CODEX_HOME` at that directory for one invocation. Use a trusted local model with sufficient context and tool support.

```sh
CODEX_HOME=/path/to/isolated-directory codex exec --ephemeral --sandbox read-only "Reply with OK"
```

The local provider uses the [Codex Responses transport](https://developers.openai.com/codex/config-reference/). A successful connection does not establish coding ability. Use a trusted workspace, review model actions and retain sandbox protections.
