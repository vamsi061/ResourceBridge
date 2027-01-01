# ResourceBridge

A cross-platform resource dashboard for macOS and Windows, SSH workers, mounted storage and llama.cpp inference.

[macOS](Docs/Setup.md#macos) and [Windows](Docs/Setup.md#windows) releases are available. The Windows app runs as one self-contained executable.

[Download ResourceBridge 0.3.1](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.3.1) · [Changelog](CHANGELOG.md) · [Setup](Docs/Setup.md) · [Architecture](Docs/Architecture.md) · [Test results](Docs/Verification.md) · [Security](SECURITY.md)

![Live memory readings and a connected Linux worker in ResourceBridge](Docs/Images/overview.png)

## What the numbers mean

The local computer keeps its installed RAM. A remote worker can hold model weights and execute layers for a compatible inference process. Other apps cannot allocate that worker’s memory.

| Reading | Interpretation |
| --- | --- |
| Available RAM | Free and inactive VM pages on this Mac, an estimate of reclaimable memory |
| Remote RAM | Available memory reported by distinct SSH hosts, capped by visible Linux cgroups |
| Nominal capacity | Installed Mac RAM plus effective host capacities, before usage and overhead |
| RPC free | Memory that the selected llama.cpp RPC devices report at discovery time |
| Allocations | Per-device model buffers reported by the running server |
| Verified distributed run | Device recognition, positive local and remote model buffers, and generated tokens from the app’s test request |

Metal shares unified memory. RPC and SSH readings can describe the same hardware. Adding every displayed figure together would double count memory.

## Try it

1. Download the macOS arm64 DMG or ZIP, or the Windows x64 executable or ZIP from the [v0.3.1 release](https://github.com/vamsi061/ResourceBridge/releases/tag/v0.3.1). Compare the download with `SHA256SUMS.txt`. The macOS app is ad hoc signed and has no Apple notarization. See [platform setup](Docs/Setup.md).
2. Open **RAM Cluster**. Verify an existing trusted loopback tunnel or add a worker in **SSH Connections**.
3. Open **Models** and add a folder of GGUF weights. Review the estimate and select **Use for inference**.
4. Start the local server and run **Benchmark**. Check the allocation rows and verification status before relying on remote compute.
5. Open **Integrations** to copy the Codex CLI configuration. Review and merge it yourself.

![Two recognized inference devices in dark mode](Docs/Images/cluster.png)

## Included

- SwiftUI, Swift Charts, Metal and Mach resource readings with local SQLite preferences.
- SSH command parsing, agent or identity-file authentication, resource probes, loopback forwarding, opt-in retries and saved cluster selections.
- Local, external and network volume discovery. TDrive WebDAV detection, staging checks and a reviewed Ollama link repair with backup.
- Ollama manifest discovery, bounded GGUF header inspection, split-file checks and remote GGUF listing.
- A download queue for pinned Hugging Face GGUF and safetensors variants, Ollama registry pulls and stable direct HTTPS files. It supports progress, resumable ranges, SHA-256 checks, local, mounted and SSH destinations, optional local staging, and restart recovery.
- Resource estimates that combine current Metal and recognized RPC device readings, with worker memory capped by probed host limits.
- llama.cpp device checks, layer count and tensor split controls, a managed server, health checks, filtered events and a prompt tester.
- Local staging for models on network or mounted volumes before server startup, plus streamed chat responses so generated text appears as it arrives.
- Copyable configuration for Codex and OpenAI-compatible clients. Ollama runs independently.

The app uses existing tools. It does not install packages or include llama.cpp, model weights, credentials or a background daemon.

## Build

```sh
Scripts/build-app.sh
open dist/ResourceBridge.app
Scripts/package-dmg.sh
```

macOS builds require a recent Swift toolchain and macOS SDK, and target macOS 14 or later. Windows builds require Bun 1.2 or newer and produce a self-contained x64 executable. See [setup](Docs/Setup.md), [Windows notes](windows/README.md) and [known limitations](Docs/Roadmap.md).
