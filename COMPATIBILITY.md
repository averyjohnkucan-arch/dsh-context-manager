# Harness compatibility

Release **0.2.2-rc5.1** targets **DeepSeek Harness 0.2.2-rc.5** and **Node.js 24.9 or newer**. The stable npm `latest` tag resolved to RC5 during verification on December 3, 2026. The alpha channel is outside this release's tested scope.

All `@deepseek-ai/dsh-*` dependencies are pinned to RC5. Do not widen these pins without repeating the integration and clean-profile tests: this plugin replaces the agent loop and token meter and coordinates native compactors across agent presets.

## Loop provenance

The RC4 and RC5 upstream `@deepseek-ai/dsh-agent-loop/lib/index.js` files are byte-for-byte identical, with SHA-256 `f09f60814d4e96a880f41b9fc3832f33c56a28f954f48810d8439ce83ad6ffa8`. The vendored implementation therefore needs no algorithm change for RC5. Its only difference is the documented `context-manager/continue` waterfall at the generation boundary.

An automated test removes that exact extension and compares the remaining file with the installed RC5 implementation. Another test verifies the package's host dependency pins and bundle entry points.

## Validation

The regression suite uses real RC5 Cordis services, session projection, token meter, agent runtime, tool executor and agent loop with deterministic adapters. It covers:

- Capacity-based verbatim retention, oversized text-tail projection and persistence restoration.
- Separate auxiliary summary requests, retries and fit constraints.
- Remaining-context output allowance and cloud provider ceilings.
- Message-free text continuation where supported, repeated-output detection and safe pauses where unsupported.
- Cancellation, tool groups, model switches and native preset-compactor coordination.
- Authenticated settings, persistence, migration and endpoint validation.

The clean-profile procedure and release artifacts are recorded in [HANDOFF.md](HANDOFF.md). The machine's active profile uses Billion Context and was not changed for this verification. This component is an alternative context manager, not an additional layer to enable alongside Billion Context.

December 3 verification: **27 tests passed, zero skipped**, syntax checks passed, and a fresh isolated RC5 web profile installed and started the packed plugin without a version exemption. The browser received the plugin bundle, read and saved settings, and received HTTP 401 for an invalid plugin token. The plugin reported zero conflicting automatic compactors and the browser reported no uncaught page errors. The test changed settings only in its isolated DSH home.

## Limits

No real model, GPU inference, paid cloud call or hidden-reasoning continuation was exercised. Deterministic lifecycle tests establish the plugin's Harness integration; they do not establish every provider's tokenizer accuracy or assistant-prefill behavior. The provider-specific continuation restrictions in the README still apply.

Existing `0.2.2-rc4.2` installations remain RC4-pinned. Updating this repository does not replace an installed package automatically. Install the RC5 release on RC5, preserve private settings and session backups, and enable only one context-management bundle.
