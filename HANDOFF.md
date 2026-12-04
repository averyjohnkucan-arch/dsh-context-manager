# Restore and maintenance handoff

This repository is **dsh-context-manager**, the standalone two-setting compaction plugin. It is separate from [Billion Context](https://github.com/averyjohnkucan-arch/billion-context). The source machine used Billion Context as its selected context manager during the December 3, 2026 handoff. Restoring that active choice does not require enabling this alternative.

## Release to restore

- Repository: <https://github.com/averyjohnkucan-arch/dsh-context-manager>.
- Plugin release: **0.2.2-rc5.2**, tag `v0.2.2-rc5.2`.
- Harness: **0.2.2-rc.5**, Node.js **24.9+**.
- Artifact: `dsh-context-manager-0.2.2-rc5.2.tgz`, accompanied by a SHA-256 file.
- No model weights, engine runtime, Python environment, API keys or GPU libraries belong to this plugin. It uses the selected DSH model adapter for chat and summary requests. Model downloads belong to the provider's restore procedure.

## Fresh installation

Choose the context manager first. If this profile already uses Billion Context or another replacement loop, disable that bundle before adding this one. Install the pinned Harness using

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
dsh --version
```

Download the tarball and checksum from the release page, then run in that download directory:

```sh
sha256sum -c dsh-context-manager-0.2.2-rc5.2.tgz.sha256
dsh plugin --profile web add ./dsh-context-manager-0.2.2-rc5.2.tgz
```

The CLI adds the package and enables its whole bundle in the selected profile. Start the profile, or restart it when idle. Use `--profile headless` to apply the same policy to a command-line profile. The bundle supplies its own loop, meter and compactor. Keep those entries together.

The **Settings → Models → Context & output** panel should appear. Fresh defaults are output buffer **32,768 tokens** and verbatim retention **30% of the declared total model capacity**. Check that the selected model declares a valid context window and that retention plus buffer leaves room for a checkpoint.

## Private state to preserve before a wipe

The code release is not a backup of private conversations or configuration. Copy these separately to storage that will survive the wipe:

- `$DSH_HOME/dsh-context-manager/settings.json` if this plugin was configured. The default root is `~/.dsh`.
- The profile's bundle selections and overrides, so the choice between this plugin and Billion Context is recoverable.
- DSH's session archives, attachments and persistence data through your normal private backup process. Existing compaction records refer to the original conversation history.
- Credentials for model providers through a private credential backup. Never add these to the public repository.

Settings contain only `outputBuffer` and `retainPercent`. Example portable file:

```json
{"outputBuffer":32768,"retainPercent":30}
```

Copy a saved settings file into the fresh DSH home before enabling this bundle. Legacy v1 policy settings are backed up and migrated to fresh defaults; they are not reinterpreted as the new two-setting policy. This release does not contain or infer the source machine's private saved choices.

## Verification before publication

The December 3 recheck used newly installed RC5 web and headless profiles, a browser session, and a deterministic text provider. With a 131,072-token window and 30% retention, each profile sent only the older prefix to the summary call, then resumed with the identical 157,249-character assistant suffix as its last message. The headless session also accepted a new user message after a process restart. The regression suite checked provider usage after a tail split and a journal replay. The results are recorded in [the restore verification](verification/rc5-restore.json).

```sh
git clone https://github.com/averyjohnkucan-arch/dsh-context-manager.git
cd dsh-context-manager
git checkout v0.2.2-rc5.2
npm ci --ignore-scripts
npm test
npm run check
npm pack --ignore-scripts
node scripts/profile-smoke.mjs "$(command -v dsh)" ./dsh-context-manager-0.2.2-rc5.2.tgz
```

For a new Harness release, compare its upstream loop with `vendor/continuation.patch`, check the meter’s `_foldEvent` hook, update every DSH version pin, and repeat the packaged-profile checks on that host. Do not use an installer version exemption as compatibility evidence.

## Known boundaries and rollback

Compaction does not preserve a model's internal KV state. Automatic interrupted text continuation requires a verified adapter prefill contract. NInfer requires assistant-prefill and thinking Off; interrupted reasoning and unverified adapters pause while preserving the partial answer. See the README for the exact behavior.

To restore native DSH management, disable or remove the whole bundle and restart DSH when idle. Existing native checkpoints remain. Removing this plugin makes its tail-projection records ignorable, so the original full assistant text becomes visible to the native meter again; context use can increase until native compaction runs. Back up private session data before switching management strategies on important chats.

All source, bundle definitions, browser code, upstream license notices and restore instructions are included in GitHub. No unpublished local build is required to install this release.
