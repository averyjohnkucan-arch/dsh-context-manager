# dsh-context-manager (v3.0.0)

KISS 3-tier staged prune-then-summarize context manager with warm-KV ordering, protected verbatim tail, and speculative pre-compaction for **DeepSeek Harness** (harness-version agnostic).

## How it works

### 1. Trigger, Output Reserve & Compaction Target
- **Trigger (default `85%`):** Either a percentage of the model's context window (`50%–95%`) OR an explicit **Output limit** token reserve on the right (`trigger = contextWindow − outputReserveTokens`).
- **Honor model max output cap (default on):** Ensures `trigger <= contextWindow − modelMaxTokens` whenever the model declares a real output cap (`< 50%` of window), while ignoring bogus `maxTokens === contextWindow` declarations.
- **Target (default `65%`):** Desired context fullness after compaction, creating a clean 20% hysteresis runway.
- **Step-end & turn-end triggers:** Compacts on `agent/pre-step` when `>= trigger`, and also when a turn finishes (`agent/status === 'idle'` via `agent.runMaintenance`) if `compactOnTurnEnd` is enabled.

### 2. 3-Tier Staged Pipeline (`[Summarized | Pruned | Verbatim]`)
At compaction time, the system prompt (index 0) and the newest **Verbatim Tail** (`trigger − pruneZone`, default `~35%` of the window) are always protected untouched. All cuts align to balanced tool-call/result pairs.

1. **Stage 1 — Dry-Run Tool Prune (0 LLM calls):**
   Middle-prunes oversized `tool/result` outputs (`> 8,192` chars → `4,096` head + marker + `1,024` tail, all configurable) inside the older **Tool-Prune Zone** (default `50%`).
   - If the dry-run brings total context `<= Target (65%)`, commits **only** the tool prunes and stops (**0 LLM calls**).
2. **Stage 2 — Warm-KV Summarize-First + Middle-Tier Prune:**
   If dry-run pruning alone would not hit `Target (65%)`:
   - Computes the balanced bottom **`33%` of remaining post-prune tokens** (capped inside the `50%` prune zone).
   - **Appends the compaction prompt to `[system, ...bottomSpan]` FIRST** while the original prefix is 100% warm in the KV cache (zero wasted re-prefill!).
   - Commits the `<compacted-summary>` checkpoint replacing `bottomSpan`, then commits tool prunes on the **middle tier** (`bottomSpan.end+1 .. pruneZone.end`), leaving the newest `~35%` verbatim.
   - **KISS rule:** Accepts the result as soon as context is `< Trigger (85%)`; only escalates (bounded by `maxCompactionPasses`) if still `>= Trigger`.

### 3. Lean Speculative Pre-Compaction (Option A)
- Starts early at `Trigger − Speculative Lead` (default `5%` lead → **`80%`**) **only** when dry-run tool pruning alone would not reach `Target (65%)`.
- Concurrent on cloud APIs & multi-slot local Basalt profiles (with optional 1-token local KV pre-warm); idle-only on `1x` local models (aborts immediately if a new turn starts before trigger).

## Install

```sh
dsh plugin --profile web add github:averyjohnkucan-arch/dsh-context-manager
```

Configure in **Settings → Context Manager** or **Plugins → dsh-context-manager → Configure**. Settings persist at `$DSH_HOME/dsh-context-manager/settings.json` (v1 and v2 settings migrate automatically with backup).

## Testing

```sh
npm test
```
