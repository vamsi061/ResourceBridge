# Verification for v0.2.0

Tested on an Apple M4 Mac with 16 GiB unified memory and an x86_64 Linux worker running a compatible llama.cpp RPC service. The checks used an existing SSH identity, strict host verification and small public model fixtures. No private addresses, keys, account data or local model weights are included.

## Automated checks

`Scripts/test.sh` completed with **36 tests passed and zero failures**. The suite covers SSH parsing and shell rejection, worker identity and cgroups, RPC device parsing and memory caps, estimates, GGUF metadata, split manifests, range validation, resumable history, SHA-256 and file safety, WebDAV space guards, Ollama identifiers, SQLite preferences, subprocess output and timeouts.

## Live checks

| Check | Observed result |
| --- | --- |
| Native app | Built and launched the SwiftUI app with the new Downloads page and live resource panels. |
| Hugging Face | Listed public GGUF variants against a pinned repository revision, grouped a complete three-file split, downloaded small fixtures, resumed an interrupted transfer and rechecked its SHA-256. |
| TDrive WebDAV | Wrote and verified a small public GGUF fixture in a new test folder. The provider rejected atomic rename; the app completed through exclusive destination creation, copy and final digest verification. |
| SSH destination | Streamed a small GGUF fixture to the Linux worker’s `~/models` directory and checked its remote size and SHA-256. The pre-existing tunnel stayed available. |
| Ollama | Pulled `all-minilm:22m` into an isolated 43.8 MiB test store, checked the manifest and each blob digest, and confirmed the tag with the isolated Ollama CLI. The normal Ollama model root was not changed. |
| llama.cpp RPC | The app recognized MTL0 and RPC0. A 128-token-context TinyStories smoke test generated 16 tokens, reported model buffers on both devices and showed a 1.40 tokens/s generation rate. It also surfaced the model’s training-context warning. |
| Resource estimate | Read the public Ornith IQ3_M metadata and bounded GGUF header, then estimated an 8192-token context with a 3:2 local/RPC split. The UI returned “May fit”; the 16.97 GB weights were not downloaded or run. |
| Package | The release app and helper are ad hoc signed. The DMG is verified and SHA-256 checksums are generated for the DMG and ZIP. |

![Live resource readings in the v0.2.0 app](Images/overview.png)

![Distributed inference smoke test in the v0.2.0 app](Images/inference.png)

The inference screenshot shows a real small-model run, including the training-context warning. The measured speed is for this short smoke test only. The resource readings are snapshots and are not a guarantee that a larger model will load.

## Unverified scenarios

No Windows worker, second independent worker, multi-worker transfer, large model download, long-duration transfer or direct URL download was tested. The Ornith estimate did not load weights. Direct URL behavior depends on the origin’s HTTPS, size and validator metadata. Provider quota reporting and random-access performance vary. Read the [known limits](Roadmap.md).
