# Verification for v0.3.1

## Checks

- `swift test`: 38 tests passed, including streamed text, completion usage and the `[DONE]` terminator.
- `cd windows && bun test`: 2 tests passed with 14 assertions, including streamed text and the `[DONE]` terminator.
- The Windows x64 standalone executable compiled successfully with Bun.
- Live model chat was not available for this check: the local inference process did not answer its `/health` request. The stream parser was tested with representative SSE events; this is not an end-to-end model run.

## Changes in this release

Both chat clients now handle SSE control markers and comments without trying to parse them as JSON. Text deltas and completed response usage continue to populate the chat and token counts.

The fix addresses a response parsing error. It does not claim a change to model loading time or token generation speed.

# Verification for v0.3.0

## Build and package checks

- The macOS arm64 app was built with the release configuration and passed `codesign --verify --deep --strict`.
- The Windows x64 app was compiled as a self-contained executable with Bun 1.3.13. It does not require Bun or Node on the target PC.
- The macOS disk image passed `hdiutil verify`; SHA-256 checksums are included with the release downloads.
- `git diff --check` passed.

## Changes in this release

Models selected from mounted or network folders are copied to a per-user local cache before llama.cpp opens them. Split GGUF files are staged as a set, the app reports copy progress, and stopping inference cancels an in-progress copy. A matching cache entry is reused while the source path, size and modification time remain the same. This targets slow model loading caused by mounted or network storage.

The inference pages on macOS and Windows consume llama.cpp's streamed Responses API and show generated text as it arrives. This reduces the wait for the first visible text; it does not increase generation throughput. No before-and-after model loading or token-speed benchmark was run for this release.

Windows runtime behavior, mapped-drive access and RPC-only clusters should be checked on the target Windows setup. The previous release's live macOS, TDrive, Linux SSH worker and small-model inference observations are documented in the [v0.2.0 verification record](Verification-v0.2.0.md).
