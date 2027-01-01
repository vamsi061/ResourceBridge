# Architecture

ResourceBridge has native desktop applications for macOS and Windows. macOS uses a Swift package, SwiftUI executable and BridgeCore library. Windows uses a Bun-built executable with a TypeScript core and a bundled web UI. Neither app runs a service at login. The optional macOS launcher adapts an installed llama.cpp shared library.

## Data flow

```text
SwiftUI window and sidebar
    Workspace on MainActor
        SQLite preferences
        macOS: Mach VM + Metal + filesystem sampling
        Windows: host memory + volume sampling
        SSHService → OpenSSH → fixed remote probes
        Toolchain → llama-cli → recognized devices
        Plan → llama-server → local Responses API
        Metrics ← filtered process output
        VolumeProvider + TeleDrive + Catalog
        ModelLookup → DownloadEngine → HTTPTransfer / OllamaStore / SSHStorage
        DownloadHistory → Transfers → Downloads
```

**UI and state.** Each feature reads observable state from Workspace. Preferences are a JSON value in a single SQLite row. A failed preferences load leaves the session temporary to avoid overwriting the existing file. The graph retains at most 60 samples. Folder scans, file copies and remote commands dispatch outside the UI thread.

**Processes.** A Job separates executable and arguments. Child uses Foundation Process with a narrow inherited environment, a drained output pipe and a bounded retained tail. CommandRunner allows test doubles. Short jobs have timeouts. The app tracks the individual processes it starts. Shutdown sends termination to those processes. An external RPC attachment has no child process to terminate.

**Worker identity.** The probe uses Linux boot identity with machine ID fallback, or a Windows machine UUID. The first enabled profile for an identity contributes to the totals. A second tunnel to a recognized duplicate is refused. The Linux probe walks visible v1 and v2 memory controllers. The effective capacity is the lowest visible limit or physical RAM, whichever is lower. Headroom is the minimum of MemAvailable, effective capacity and remaining cgroup allowances. All measurements are snapshots.

**Device selection.** External loopback attachment is exclusive. Otherwise selected active worker ports are passed to llama.cpp in profile order. A discovery generation ID discards older responses. The RPC argument must precede device selection in the tested llama.cpp parser. The app checks for each requested endpoint in the device list. BLAS entries with zero capacity are excluded.

**Memory estimates.** DeviceMemory combines current Metal and recognized RPC free-memory readings. Duplicate worker identities count once; managed worker RPC capacity is capped by that worker’s current host headroom. External RPC attachments have no host probe and become unavailable after the discovery snapshot expires. RunEstimate uses the model file size, an FP16 key and value cache estimate, and a reserve of 12% of weights or 512 MiB, whichever is larger. With complete metadata the cache formula uses four bytes times layers, head dimension, KV heads and context. Otherwise the UI identifies a 256 KiB per-token fallback. This is a planning estimate. Tensor placement, model architecture, CPU buffers, drivers and cache formats change actual demand.

**Inference.** InferenceBackend separates local HTTP requests from the UI. The app polls health, streams Responses API text deltas to the chat view, and checks token usage when the stream completes. Metrics processes chunks across line boundaries and keeps only typed server events. A positive buffer for every selected device and a successful generated response are both required for the distributed badge. The CPU buffer can remain allocated alongside GPU and RPC buffers.

**Model startup.** Models found on network-backed volumes are copied to an application cache before llama.cpp opens them. The copy is buffered, checked against the catalog byte count and atomically published in the cache. macOS stores staged models under `~/Library/Caches/ResourceBridge/Models`; Windows uses `%LOCALAPPDATA%\\ResourceBridge\\Models`. Local models start directly from their source path.

**Storage.** VolumeProvider enumerates mounted volumes. TDrive detection checks the filesystem’s actual mount point and a readable directory. The storage scanner measures local mount staging separately from remote quota. Download destinations capture their mount identity and are revalidated during transfer. Partial files are private, single-link regular files. HTTP resume requires a matching range and a strong ETag or published digest. Existing final files are verified against a known digest and never overwritten. Local files publish with a no-replace rename; providers that reject that operation use an exclusive destination create, copy and rehash. SSH transfers use validated leaf names and stream bytes through a foreground OpenSSH process to a worker-owned partial, then check remote size and SHA-256 before publishing. The macOS Ollama path repair uses an atomic symlink exchange with a retained backup.

**Model sources.** Hugging Face repository listings resolve to a commit SHA before variants are shown. GGUF and safetensors shard sets are grouped only when every numbered file is present. A Hugging Face read token is read from Keychain for requests and is not copied into transfer history. Direct URLs require HTTPS and stable file metadata. Ollama pulls use a separate foreground Ollama process bound to loopback and pointed at the selected model store; the normal Ollama process and model root are not redirected. DownloadHistory stores queue state and verified hashes in Application Support. A resumed job rechecks destination identity, file prefix and source validator.

**Extension points.** Add a VolumeProvider for a new storage integration, an InferenceBackend for another API, or a CommandRunner for a test transport. The application chooses concrete services at the boundary. No synthetic metrics enter the normal application.
