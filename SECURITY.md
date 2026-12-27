# Security and privacy

## Trust boundaries

- Use only trusted hosts and trusted llama.cpp builds. The [upstream RPC documentation](https://github.com/ggml-org/llama.cpp/tree/master/tools/rpc) describes the experimental backend and its security limitations. SSH protects transport. It cannot make a malicious worker safe. Assume selected workers can see model tensors and inference data.
- Bind the worker only to remote loopback. All application forwards bind to local loopback. Never publish an unauthenticated RPC port, including through router forwarding, a public proxy or a shared tunnel.
- The HTTP server listens on 127.0.0.1. The app restricts browser origins on compatible builds and disables the web UI. Local processes can access the unauthenticated server. Use a trusted single-user Mac and stop the session when finished.
- Models and executable directories are trusted input. The app can run binaries in standard locations or a user-selected build directory. The optional helper loads an existing shared library. Inspect the build and its dependencies before use.

## SSH and secrets

The command parser accepts a restricted subset of ssh arguments. It does not evaluate shell syntax. Remote operations use fixed commands and validated file leaf names. SSH runs in batch mode with strict known-host checks, no agent forwarding, no known-host updates and no automatic host-key enrollment. Identity paths, hostnames and usernames are local configuration data. Passwords and private key bytes are never requested. Use OpenSSH and the macOS agent or Keychain to unlock identities.

Hugging Face read tokens can be saved in Keychain. The app sends a saved token only to the Hugging Face host over HTTPS, removes it when a redirect leaves that host, and does not put it in download history. Direct model URLs must use HTTPS and cannot include embedded credentials or query strings.

Preferences reside in `~/Library/Application Support/ResourceBridge/settings.sqlite` within a user-only directory. They are not encrypted separately. The app has no telemetry or account sign-in. It keeps filtered inference events and the prompt tester in memory. It does not intentionally write transcripts or raw process output to disk. System logs, crash reports, external tools and the clipboard have their own privacy policies. Review screenshots and pasted commands before sharing them.

## File safety

Only repair a broken symbolic link after reviewing the current and proposed paths. Pause other writers. An unmounted directory, ordinary directory at the link path or a changed target prevents the normal repair. The old symlink stays in a hidden backup. An interrupted operation can leave an extra hidden link. Inspect it before changing anything.

Downloads never intentionally replace a completed destination. HTTP resume validates a strong ETag or published digest and the exact Content-Range before appending. File length and SHA-256 are checked before publication, then the digest is recorded in local history. On mounted providers that reject atomic rename, the app uses an exclusive create, copies and rechecks the final file. SSH jobs use a generated partial name and validated model filename. Ollama runs an isolated process for its selected store and verifies the manifest layers after pull. Keep backups and use trusted directories. Avoid untrusted concurrent writers.

## Distribution and reports

The preview has a local ad hoc signature. SHA-256 checksums help detect transfer errors. They do not establish publisher identity. Review the source before using the app on a sensitive system. Do not disable macOS security protections.

Please use GitHub private vulnerability reporting if available. For public issues, remove keys, connection strings, usernames, private hostnames, local paths and prompt data. Do not post exploit details or secrets publicly.
