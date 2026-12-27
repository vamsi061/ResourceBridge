# Setup

## Install v0.2.0

Choose the arm64 DMG or ZIP from the [v0.2.0 release page](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.2.0). Compare the downloaded file’s SHA-256 with `SHA256SUMS.txt`. From the directory containing the download, run `shasum -a 256 ResourceBridge-0.2.0-arm64.dmg`. Open the disk image and drag the app to Applications. The archive is an alternative to the disk image.

This build carries an ad hoc signature. It has no Developer ID or notarization ticket. If macOS blocks it, review the source and build locally. Keep Gatekeeper enabled.

## Build from source

Install Apple’s command line developer tools or Xcode with a current macOS SDK and Swift 6. The package uses Swift 5 language mode. No third-party Swift packages are required.

```sh
git clone https://github.com/vamsi061/ResourceBridge.git
cd ResourceBridge
git checkout v0.2.0
Scripts/test.sh
Scripts/build-app.sh
open dist/ResourceBridge.app
```

The build script compiles a small server adapter and a native icon, constructs an app bundle and verifies its local signature. Use `Scripts/build-app.sh debug` for a debug app. Running the Swift package directly omits the bundle adapter and icon.

## Connect a worker

Use a private, trusted machine. Verify its SSH host key through a separate trusted channel, then establish a normal Terminal connection before using ResourceBridge. Unlock your SSH identity in the agent. The app uses noninteractive OpenSSH with strict host checks and ignores user SSH config files. Enter a real hostname or address and port. ProxyJump and config aliases are outside this release.

```sh
ssh -p 2222 user@worker.example
```

Paste that form into **SSH Connections → Add worker** and choose **Parse**. Review the fields, choose Linux or Windows and save. A profile stores the key path only. **Probe** measures the round trip including authentication and commands. **Tunnel to RPC** connects to an existing remote service. **Start RPC + tunnel** runs a foreground Linux binary on remote loopback. Disconnect closes the app’s SSH process. Confirm shutdown on the remote machine if a worker was started through SSH.

Use the same [llama.cpp RPC build](https://github.com/ggml-org/llama.cpp/tree/master/tools/rpc) on both ends. Enable `GGML_RPC` when building. Keep the server bound to `127.0.0.1`. A remote Windows host needs OpenSSH, PowerShell and an already-running RPC process. For an existing local forward, enter its local port in RAM Cluster and select **Attach & verify**. External attachment is exclusive of app-managed ports. Detach leaves the original tunnel running.

Select workers to make a cluster and save the selection under a name. Loading a selection changes eligible members. Connect each chosen worker and confirm the device list before starting. A split such as `1,1` gives two devices equal relative weights. Backend rounding and tensor placement can produce unequal allocations.

## llama.cpp and models

Settings checks `~/llama.cpp/build/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. You can explicitly choose another trusted binary folder. A standalone `llama-server` is preferred. The bundled helper can run a compatible `libllama-server-impl.dylib` using its C++ entry point when the executable is missing. Use a matching standalone server if your ABI differs.

Models scans standard local folders, Ollama manifests and mounted TDrive storage. Add extra directories with the native folder picker. Scan SSH to list files under the worker’s models directory. To run remote weights, make them readable through a mounted path or copy them locally. RPC transports computation and tensors, not arbitrary remote paths.

Choose a model and start the server on a free loopback port. Start with a modest context. Test with **Benchmark**, then review the filtered server events, context use and buffer allocations. Only a successful response with reported model buffers on each selected device qualifies as verified. The prompt tester sends independent requests. Stop the server before changing devices.

## TDrive integration

Open TDrive, mount the provider and refresh Storage. ResourceBridge checks the actual filesystem beneath `~/Library/Caches/TDrive/mounts/mount-*/Mac`. An empty directory left by a previous mount is insufficient. The checker examines `~/.ollama-tdrive/models/blobs`. A proposed target must be an existing readable `Mac/ollama/models/blobs` directory.

Pause Ollama activity before changing links. Review the current and proposed destinations. Confirmation rechecks the filesystem and symlink, exchanges the links atomically and verifies the result. The old link remains next to the current one as `.blobs-backup-<UUID>`. Keep this backup until you have verified your models. No weights move. If the target changes, refresh and review again.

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
