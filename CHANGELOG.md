# Changelog

## 0.2.0

### Added

- A Downloads page for Hugging Face GGUF and safetensors repositories, Ollama registry models and direct HTTPS model files.
- Complete shard grouping pinned to a Hugging Face commit, optional Keychain-backed Hugging Face access, one-at-a-time queueing, resumable HTTP ranges, file SHA-256 verification and saved queue recovery.
- Local, mounted TDrive/WebDAV and Linux SSH destinations, optional local staging, streaming progress, destination checks and non-overwriting publication.
- Isolated Ollama pulls that use the selected store and verify the resulting manifest and blobs without changing an existing Ollama server’s model root.
- Combined Metal/RPC memory readings with per-worker caps, a model fit estimate, KV cache and runtime reserve estimates, and live model/KV allocation and process RSS readings.
- WebDAV fallback for providers that refuse atomic rename: exclusive final-file creation followed by copy and digest verification.

### Verified

- 36 automated tests passed.
- Small public GGUF transfers exercised on local storage, TDrive WebDAV and an SSH worker; resume, split grouping and SHA-256 verification checked.
- An isolated 43.8 MiB Ollama model pull completed and passed blob verification.
- A small llama.cpp run reported model buffers on local Metal and an RPC worker and generated a response.
- The Ornith IQ3_M estimate used public metadata and a bounded header read only. Its 16.97 GB weights were not downloaded or run.

The Apple Silicon app is ad hoc signed and not notarized. See [Setup](Docs/Setup.md) and [known limits](Docs/Roadmap.md).
