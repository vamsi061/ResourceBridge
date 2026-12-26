# Known limits and roadmap

## Scope of 0.1.0

- The release targets Apple Silicon. Testing covered one Mac and one Linux worker. It did not establish support across every macOS release, Windows configuration, container runtime or multi-GPU topology.
- Worker totals depend on visible machine identifiers and cgroups. Hidden parent limits, virtual machines and cloned identities can distort estimates. An external tunnel has no SSH identity or cgroup data. The displayed probe time includes authentication and command execution.
- The app manages one local server. Device names, log formats and command options vary by llama.cpp revision. For shared-library builds, the C++ adapter is ABI-specific. Use a matching standalone server when needed. Linux worker shutdown depends on how the remote foreground process handles SSH hangup.
- The app estimates fit for the selected cluster. It cannot guarantee layer placement or out-of-memory avoidance. It does not implement OS-wide RAM pooling, distributed swap or transparent memory pressure relief.
- GGUF inspection reads a bounded metadata prefix, stops at unsupported arrays and skips tokenizer-only fixtures. It does not verify full tensor integrity or checksums. Scans are limited to five levels, 6,000 entries per root and 1,500 manifest entries per store. Split GGUF discovery starts from the first part. Unmounted SSH listings are limited to 500 paths and may show individual shards.
- Browsing and copying use macOS-mounted paths. SSH-only files require a separate mount or transfer before local inference. TDrive and WebDAV quotas can be unknown. Measured staging bytes cover the TDrive mount-staging directory only. Provider caches elsewhere are not included. Remote locking, random access and atomic renames may fail.
- Integration settings are copied for review. The app never rewrites other tools’ configuration. The built-in prompt tester makes independent requests. Codex transport compatibility does not imply model quality or reliable tool use.
- The downloadable build is ad hoc signed. Developer ID distribution and Apple notarization remain future work.

## Next steps

1. Validate multiple Linux and Windows workers, interrupted tunnels, nested containers and heterogeneous accelerators. Add backend capability negotiation and authenticated API sessions.
2. Add explicit SFTP browsing and transfer adapters, provider-specific quota reporting and storage integrity checks.
3. Expand GGUF metadata support, per-layer estimates and cluster comparisons. Add benchmark history with hardware and context metadata.
4. Add token streaming, multi-turn test conversations, additional provider adapters and a signed, notarized release pipeline.
