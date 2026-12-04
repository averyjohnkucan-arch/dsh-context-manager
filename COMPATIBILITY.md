# Harness compatibility

Context Manager **0.2.2-rc5.2** targets **DeepSeek Harness 0.2.2-rc.5** and Node.js **24.9 or newer**. RC5 was npm’s `latest` release on December 3, 2026. The plugin pins all host-facing DSH packages to this version.

## Integration points to verify when updating

- The RC5 upstream `@deepseek-ai/dsh-agent-loop/lib/index.js` has SHA-256 `f09f60814d4e96a880f41b9fc3832f33c56a28f954f48810d8439ce83ad6ffa8`. The fidelity test applies [the continuation patch](vendor/continuation.patch) to that package and compares every byte with the vendored loop.
- The loop asks a verified adapter about continuing a truncated reply in the same turn. It defers regenerated runtime, skill and time reminders on that prefix request. New user input, route changes, cancellation and actionable notices keep their normal precedence.
- RC5 takes a snapshot of priced messages when a new assistant receipt arrives. The meter handles a verbatim-tail record at its journal position inside `_foldEvent`. A regression test checks both the live and replayed receipts against a known 58,002-token total.
- RC5’s authenticated, owner-only connection route serves the settings card. The compactor can activate in a headless profile with no web server.

## Tests

The 29 regression tests exercise the runtime, tool executor, projections, compaction retries, output budgets, unsupported continuation and cancellation. A separate CI step installs the packed release into a fresh headless profile, runs a deterministic cutoff through the ordinary DSH entry point, checks the assistant suffix on the resumed call, and sends new input after restarting the process.

The December 3 web check also exercised the stock Harness browser chat and the settings card in an isolated profile. The fixture used a 131,072-token window. A 30% tail cost **39,321 estimated tokens** under the RC5 meter. The summary received the old-text sentinel and excluded the tail-only sentinel. The next provider call contained the system prompt, checkpoint and exact retained assistant text, in that order. [Recorded results](verification/rc5-restore.json)

These tests exercised a deterministic text adapter. Hardware inference, vendor-specific tokenizers and recovery of hidden reasoning state require provider-specific verification. See the [restore handoff](HANDOFF.md) for installation, private backups and rollback.
