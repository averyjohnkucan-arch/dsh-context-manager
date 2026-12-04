# DSH Context Manager 0.2

For DeepSeek Harness `0.2.2-rc.5` and Node.js 24.9 or newer, open **Plugins → Add plugin** and paste `https://github.com/averyjohnkucan-arch/dsh-context-manager`.

Buffer-triggered compaction and verbatim retention for **DSH 0.2.2-rc.5**.

## Two settings

Open **Settings → Models → Context & output**.

| Setting | Default | Meaning |
|---|---:|---|
| Output buffer | 32,768 tokens | Compact at a generation boundary when less than this much context remains. Not a response-length cap. |
| Keep verbatim | 30% | Minimum recent tail, calculated from the model's total capacity. 30% of 1,000,000 keeps 300,000 tokens. |

The response allowance is estimated remaining context minus one token. No fixed summary reserve is subtracted from ordinary output. Cloud providers retain their declared output ceilings. A physical context window and provider output ceiling still apply; this plugin cannot make a single request unlimited. DSH's meter is an estimate, so “minus one” is a request-budget rule, not a promise of exact tokenizer agreement.

The buffer is checked after naturally finished responses, at output-limit stops, and before new requests (including tool cycles, new inputs and model switches). Natural completion remains complete; after compaction the chat waits for its next input. Interrupted output can continue within the same turn without a synthetic user or “Continue” message, subject to the engine limitations below. User cancellation or pending input prevents automatic continuation.

## Verbatim tail and separate summary

The plugin keeps the recent tail outside the auxiliary summarization request. It sends the older selected region plus system instructions, relevant tool declarations, and a summarization instruction separately. The active context becomes system instructions, an older-history checkpoint, and the unchanged recent tail. Tool boundaries can increase the retained amount beyond the requested minimum.

A single huge text-only response is handled by keeping its exact suffix. The original full response and stream remain in the archive, with no duplicate assistant message added to the transcript. An ignorable plugin record projects the suffix into model-visible history. Opaque reasoning blocks, tool calls and other structured blocks are not sliced. If there is no safe range that preserves the requested tail, the operation stops rather than silently discarding it.

The output buffer is an early trigger. If a request still fits and a whole tool-call group prevents restoring the buffer, the plugin keeps that history and uses the remaining space for the next reply. A checkpoint that is the only eligible older message can also wait until more history becomes eligible. At a physical limit or provider-reported overflow, the plugin attempts a shrinking checkpoint and can use a smaller reserve when the retained tail requires it.

Summary output must fit its separate request and leave room for checkpoint framing and the verbatim tail. Truncated, empty or oversized summaries get up to three attempts. Each retry asks for a shorter checkpoint and keeps the full safe generation allowance. If all attempts fail under ordinary pressure, the next request can proceed while it fits and the same eligible range is retried when its allowance improves. Provider errors and cancellations propagate. Native compaction records retain the original conversation and its provenance.

## Continuation support — read before installing

The replacement can continue a trailing assistant **text** prefix on NInfer without adding a user message when its server was launched with `--assistant-prefill` and the request's thinking mode is Off. It checks the saved profile and selected effort before resuming. It does not change your engine profiles or thinking defaults. The real DSH agent loop is tested with a deterministic adapter. GPU inference is not exercised by the regression suite.

**Interrupted thinking is not universally supported.** The NInfer server's current assistant-prefill implementation explicitly rejects reasoning-bearing final assistant messages. On NInfer reasoning cutoffs, and on adapters without a verified prefix-continuation contract, the plugin preserves the partial response and pauses. It reports the reason in Context & output. It never inserts a hidden continuation prompt or claims the old hidden model state survived compaction.

Other adapters can implement `contextManagerCanContinue({model, content, reasoningEffort})` and return `true` once their message-free prefix behavior is implemented and verified. Unverified cloud, Strata and Dory routes are not silently treated as supported. Their ordinary compaction and retention work, but automatic cutoff continuation pauses.

## Runtime integration

Compaction runs in both the web and headless profiles. Its settings panel uses the Harness owner session. The bundle coordinates native compactors across agent presets and supplies a loop based on DeepSeek's MIT-licensed RC5 release. On a supported continuation, the assistant prefix stays last. DSH regenerates runtime, skill and time reminders on the next ordinary step. Real user messages and actionable notices follow normal admission. The token meter applies tail cuts as it replays the journal so subsequent provider usage receipts still describe the projected conversation. The upstream license and exact loop patch are in `vendor/`.

This version pins DSH 0.2.2-rc.5 because it relies on that release's lifecycle and persistence contracts. Do not widen the range without testing the next host version.

Install the npm tarball as a DSH bundle and restart DSH. Settings are stored in `$DSH_HOME/dsh-context-manager/settings.json` (normally `~/.dsh/dsh-context-manager/settings.json`). Old v1 settings are backed up to `settings-v1-backup.json` and replaced by the fresh two-setting defaults. Disable or remove the **whole bundle**, then restart, to restore native loop, meter and preset policies. Existing checkpoints remain. Tail projection records are ignorable without the plugin, so removing it restores the full original assistant message for that projected tail; that can increase context usage until the native compactor reduces it.

## Development

```sh
npm install --ignore-scripts
npm test
npm run check
npm pack
```

Tests cover the real current DSH loop, full-capacity retention arithmetic, separate summary calls, text-tail preservation, no-message continuation, repeated-output stopping, summary failure retries, cancellation, provider limits and preset coordination. No credentials are required.

## Restore and handoff

For an exact fresh installation, private-state backup, rollback and future maintenance, follow [HANDOFF.md](HANDOFF.md). Current verification and loop provenance are recorded in [COMPATIBILITY.md](COMPATIBILITY.md). This plugin contains no model weights and downloads no models; model acquisition belongs to your selected provider.

Enable only one context-management bundle. If restoring the instance that selected **Billion Context**, keep that selection and leave this alternative disabled.
