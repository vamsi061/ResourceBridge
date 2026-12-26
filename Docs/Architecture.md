# Architecture

ResourceBridge is a Swift package with a native SwiftUI executable and a separate BridgeCore library. No service runs at login. A small optional launcher adapts an installed llama.cpp shared library.

## Data flow

```text
SwiftUI window and sidebar
    Workspace on MainActor
        SQLite preferences
        Mach VM + Metal + filesystem sampling
        SSHService → OpenSSH → fixed remote probes
        Toolchain → llama-cli → recognized devices
        Plan → llama-server → local Responses API
        Metrics ← filtered process output
        VolumeProvider + TeleDrive + Catalog + Transfer
```

**UI and state.** Each feature reads observable state from Workspace. Preferences are a JSON value in a single SQLite row. A failed preferences load leaves the session temporary to avoid overwriting the existing file. The graph retains at most 60 samples. Folder scans, file copies and remote commands dispatch outside the UI thread.

**Processes.** A Job separates executable and arguments. Child uses Foundation Process with a narrow inherited environment, a drained output pipe and a bounded retained tail. CommandRunner allows test doubles. Short jobs have timeouts. The app tracks the individual processes it starts. Shutdown sends termination to those processes. An external RPC attachment has no child process to terminate.

**Worker identity.** The probe uses Linux boot identity with machine ID fallback, or a Windows machine UUID. The first enabled profile for an identity contributes to the totals. A second tunnel to a recognized duplicate is refused. The Linux probe walks visible v1 and v2 memory controllers. The effective capacity is the lowest visible limit or physical RAM, whichever is lower. Headroom is the minimum of MemAvailable, effective capacity and remaining cgroup allowances. All measurements are snapshots.

**Device selection.** External loopback attachment is exclusive. Otherwise selected active worker ports are passed to llama.cpp in profile order. A discovery generation ID discards older responses. The RPC argument must precede device selection in the tested llama.cpp parser. The app checks for each requested endpoint in the device list. BLAS entries with zero capacity are excluded.

**Memory estimates.** Local headroom uses the lower of estimated available memory and reported local accelerator free memory. For managed workers the device sum per endpoint is capped by that worker’s available host RAM. An external port has no host probe. The estimate adds file size, FP16 key and value cache bytes and a reserve of 12% of weights or 512 MiB, whichever is larger. With complete metadata the cache formula uses four bytes times layers, head dimension, KV heads and context. Otherwise the UI identifies a 256 KiB per-token fallback. This is a planning estimate. Tensor placement, model architecture, CPU buffers, drivers and cache formats change actual demand.

**Inference.** InferenceBackend separates local HTTP requests from the UI. The app polls health, sends a standalone Responses request and checks token usage. Metrics processes chunks across line boundaries and keeps only typed server events. A positive buffer for every selected device and a successful generated response are both required for the distributed badge. The CPU buffer can remain allocated alongside GPU and RPC buffers.

**Storage.** VolumeProvider enumerates mounted volumes. TDrive detection checks the filesystem’s actual mount point and a readable Mac directory. The storage scanner measures local mount staging separately from remote quota. Repair uses an atomic symlink exchange with a retained backup. Transfer checks partial-file ownership, locks, prefix bytes, space and source stability before finalizing with a no-replace rename. Unsupported operations surface as errors.

**Extension points.** Add a VolumeProvider for a new storage integration, an InferenceBackend for another API, or a CommandRunner for a test transport. The application chooses concrete services at the boundary. No synthetic metrics enter the normal application.
