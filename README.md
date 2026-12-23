# dsh-context-manager (v2.1.0)

Headroom-based, two-step prune-then-compact plugin with protected verbatim tail and projected-at-full concurrency-aware speculative pre-compaction for **DeepSeek Harness (`0.2.2-rc.4`+)**.

## How it works

### 1. Headroom-based triggers (scales from 64k to 4M+ context windows)
Instead of naive fixed percentage triggers (which starve small windows and waste hundreds of thousands of tokens on 1M–4M windows), compaction triggers based on **remaining tokens before `contextWindow`**:

| Window | Default hard headroom (`65,536`) | Hard trigger | Speculative trigger (`131,072`) |
|---:|---:|---:|---:|
| 128k | 44.8k (clamped ≤35%) | 83.2k (65.0%) | 57.6k (45.0%) |
| 262k | 65.5k | 196.6k (75.0%) | 131.1k (50.0%) |
| 500k | 65.5k | 434.5k (86.9%) | 368.9k (73.8%) |
| 1M | 65.5k | 983.0k (93.8%) | 917.5k (87.5%) |
| 4M | 65.5k | 4.13M (98.4%) | 4.06M (96.9%) |

Models declaring `maxTokens === contextWindow` (e.g., Basalt local profiles, Flint, SubQ, Kimi) are handled cleanly without zeroing out the message budget.

### 2. Protected 40% verbatim tail + Two-step prune-then-compact
At hard compaction time, the active conversation is partitioned (keeping the system prompt at index 0 untouched and aligning every edge to balanced tool-call/result pairs):

1. **Protected Verbatim Tail (newest `40%`):** Never pruned, never summarized.
2. **Step 1 — Dry-Run Tool-Result Prune Fast Path (0 LLM calls):**
   Dry-runs middle-pruning of oversized `tool/result` outputs (`> 8,192` chars → `4,096` head + marker + `1,024` tail) **only inside the older region**.
   - If pruning cuts the older region by **≥50%** and drops total tokens below the hard trigger, commits those prunes only and stops (**zero LLM calls**).
3. **Step 2 — Escalation (Oldest-Half Summary + Newer-Half Prune):**
   When pruning alone is not enough, splits the older region at its balanced midpoint:
   - Summarizes the **oldest half FIRST** (while the conversation prefix KV cache is still hot — or commits a ready speculative summary!) into one `<compacted-summary>` checkpoint.
   - Immediately prunes oversized tool outputs in the **newer half** of the older region.
   - Leaves the **newest 40% verbatim tail** completely untouched.

### 3. Concurrency-aware speculative pre-compaction & local KV pre-warming
When remaining tokens drop below `speculativeHeadroomTokens` (and Step 1 pruning alone will not suffice):
- **Cloud APIs & multi-slot local Basalt profiles (`maxRunning >= 2`):** Runs background summarization of the oldest immutable half concurrently (forwarding `reasoningEffort` so Qwen4 steering pool keys stay aligned). On multi-slot local models (`prewarmLocalKv: true`), optionally sends a best-effort `maxTokens: 1` pre-warm on the simulated post-commit prefix so Basalt caches it in RAM/NVMe.
- **Single-slot (`1x`) local models:** Never blocks an active foreground turn; runs **only during idle time between turns** and aborts immediately if a new turn starts before the hard trigger.
- Never writes `compaction/start` during speculation; commits atomically via `selected-span` stability verification when hard compaction (or `/compact`) triggers.

## Install

In DeepSeek Harness (`0.2.2-rc.4`+):

```sh
dsh plugin --profile web add github:averyjohnkucan-arch/dsh-context-manager
```

Or in **Plugins → Add plugin**, paste:

```
https://github.com/averyjohnkucan-arch/dsh-context-manager
```

Settings are available in **Settings → Models → Headroom Compaction** and stored at `$DSH_HOME/dsh-context-manager/settings.json`.

## Testing

```sh
npm test
```
