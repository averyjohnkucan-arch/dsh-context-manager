# Restore and maintenance handoff

This repository is **dsh-context-manager**, the standalone two-setting compaction plugin. It is separate from [Billion Context](https://github.com/averyjohnkucan-arch/billion-context). The source machine used Billion Context as its selected context manager during the December 3, 2026 handoff. Restoring that active choice does not require enabling this alternative.

## Release to restore

- Repository: <https://github.com/averyjohnkucan-arch/dsh-context-manager>.
- Plugin release: **0.2.2-rc5.1**, tag `v0.2.2-rc5.1`.
- Harness: **0.2.2-rc.5**, Node.js **24.9+**.
- Artifact: `dsh-context-manager-0.2.2-rc5.1.tgz`, accompanied by a SHA-256 file.
- No model weights, engine runtime, Python environment, API keys or GPU libraries belong to this plugin. It uses the selected DSH model adapter for chat and summary requests. Model downloads belong to the provider's restore procedure.

## Fresh installation

Install the pinned Harness and choose one context manager for the fresh profile:

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
dsh --version
```

Download the tarball and checksum from the release page, then run in that download directory:

```sh
sha256sum -c dsh-context-manager-0.2.2-rc5.1.tgz.sha256
dsh plugin --profile web add ./dsh-context-manager-0.2.2-rc5.1.tgz
```

That CLI command installs the package. Enable the **whole bundle** in DSH's plugin manager and restart only when no task is running. You can instead paste the repository URL into **Plugins → Add plugin**; the release tarball is the reproducible option when the default branch has moved.

Before enabling, disable Billion Context or another replacement compactor/loop bundle. This package's `cordis.patch.yml` disables the native automatic compactor, agent loop and meter, then inserts the matching plugin-owned loop, meter and settings plugin. Do not enable only the settings entry, omit its companion entries, or combine the bundle with another loop replacement.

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

The RC5 release is checked with a clean dependency install, the full regression suite, JavaScript syntax checks, a packed archive and a fresh isolated RC5 web profile. The original active profile, its context-manager selection and running inference are left untouched. Tests use deterministic adapters and local HTTP; no paid call or GPU model is needed.

The December 3 run passed all **27 tests** with no skips. The isolated web test confirmed the package loaded without a version exemption, its browser bundle was delivered, settings persisted through the real HTTP route, invalid authorization was rejected, and no conflicting automatic compactor or uncaught browser error remained. Machine-readable results are in `verification/rc5-restore.json`.

```sh
git clone https://github.com/averyjohnkucan-arch/dsh-context-manager.git
cd dsh-context-manager
git checkout v0.2.2-rc5.1
npm ci --ignore-scripts
npm test
npm run check
npm pack --ignore-scripts
```

For a new Harness release, compare its upstream loop, rebase the one documented hook if needed, update **every** DSH version pin and loop provenance note, and repeat these checks on the new host. Do not use an installer version exemption as compatibility evidence.

## Known boundaries and rollback

Compaction does not preserve a model's internal KV state. Automatic interrupted text continuation requires a verified adapter prefill contract. NInfer requires assistant-prefill and thinking Off; interrupted reasoning and unverified adapters pause while preserving the partial answer. See the README for the exact behavior.

To restore native DSH management, disable or remove the whole bundle and restart DSH when idle. Existing native checkpoints remain. Removing this plugin makes its tail-projection records ignorable, so the original full assistant text becomes visible to the native meter again; context use can increase until native compaction runs. Back up private session data before switching management strategies on important chats.

All source, bundle definitions, browser code, upstream license notices and restore instructions are included in GitHub. No unpublished local build is required to install this release.
