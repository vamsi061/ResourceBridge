# Verification for v0.1.0

Tested on Apple M4 with 16 GiB of unified memory, macOS 27.2.1, Swift 6.4.2 and the command line developer tools. The Linux target was an x86_64 worker running a compatible RPC service. The tests used an existing SSH identity and strict host verification. No private addresses, keys, personal configuration or model files are included.

## Automated checks

Both `Scripts/test.sh` and `Scripts/test.sh -c release` completed with **19 tests passed and zero failures**. The script supplies the Swift Testing macro plugin path for the standalone developer tools when present.

The suite covers SSH parsing and rejection of shell syntax, loopback forwarding, host identity and cgroups, device parsing, registration order, split weights, allocation evidence, context and staging estimates, malformed GGUF data, missing split parts, stale symlink previews, backup retention, refusal to replace directories, resumable files, non-overwrite behavior, SQLite round trips, subprocess output and timeouts.

## Live checks

| Check | Observed result |
| --- | --- |
| Native launch | The app extracted from the release ZIP opened and showed live memory samples and mounted storage. |
| Worker wizard | Parsed an SSH command, saved an offline temporary profile, confirmed removal and returned to the empty state. |
| SSH and RPC | A real resource probe returned Linux, four logical CPUs and about 6.9 GiB available. A separate temporary forward exposed the worker on loopback. The original tunnel remained available. |
| Device discovery | llama.cpp 1.2.0-dev, revision 525dba5, listed MTL0 and RPC0. The latter reported 8,032 MiB free. |
| Generation | The native application ran the small [TinyStories GGUF](https://huggingface.co/ggml-org/models/tree/main/tinyllamas) with 128-token context and a 1,1 split. The server logged 4.94 MiB CPU, 2.14 MiB Metal and 10.41 MiB RPC model buffers. The in-app benchmark received 16 tokens in 19.93 seconds with a reported generation rate of 1.34 tokens/s. |
| Responses API | A separate distributed request returned HTTP 200 and eight generated tokens. |
| Codex CLI | Version 0.172.0 completed an isolated, ephemeral, read-only request against a local llama.cpp Responses endpoint with a [small instruction model](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF). It echoed context and did not follow the prompt reliably. The test verified transport only. |
| Storage | Detected a live TDrive WebDAV mount, rejected a stale mount directory and identified a broken Ollama blobs link. With approval, exchanged the link, retained the original and verified a 397,807,936-byte blob through the repaired path. The Models page found the manifest. |
| Packaging | Verified the ad hoc app and helper signatures, the DMG checksum and SHA-256 values of both archives. |

![Distributed run in the native inference panel](Images/inference.png)

The screenshots show real data in a development build. A temporary in-memory profile used the label Linux worker. Starting a new installation creates no sample workers. The reported rates describe one short test on a small model and should not be used to predict large-model throughput.

## Unverified scenarios

No Windows worker or second independent Linux worker was available for testing. Starting a new remote RPC daemon was not exercised because the target already had a working service. Windows probing, multi-worker splits, forced disconnect recovery, large WebDAV transfers and third-party clients other than Codex remain unverified. No system load or long-duration stability claims are made. Read the [known limits](Roadmap.md).
