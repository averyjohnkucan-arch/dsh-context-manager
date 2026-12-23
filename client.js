window.__ModuleLoader__.load({
  id: 'dsh-context-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    return {
      inject: ['slots'],
      apply(ctx) {
        function HeadroomCard() {
          const [draft, setDraft] = React.useState(null);
          const [status, setStatus] = React.useState(null);
          const [message, setMessage] = React.useState('');
          const [busy, setBusy] = React.useState(false);

          async function api(action, payload) {
            const fallback = window.__DSH_CONTEXT_MANAGER__;
            const url = fallback?.path || '/api/dsh-context-manager/settings';
            const headers = { 'Content-Type': 'application/json' };
            if (fallback?.token) headers.Authorization = 'Bearer ' + fallback.token;
            const response = await fetch(url, {
              method: 'POST',
              credentials: 'same-origin',
              headers,
              body: JSON.stringify({ action, payload }),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Request failed');
            return data.result;
          }

          React.useEffect(() => {
            let alive = true;
            api('list')
              .then((res) => {
                if (!alive) return;
                setDraft(res.settings);
                setStatus(res);
              })
              .catch((err) => {
                if (alive) setMessage(err.message);
              });
            return () => {
              alive = false;
            };
          }, []);

          async function save() {
            setBusy(true);
            setMessage('');
            try {
              const res = await api('configure', draft);
              setDraft(res.settings);
              setStatus(res);
              setMessage('Saved. Applies to the next step.');
            } catch (err) {
              setMessage(err.message);
            } finally {
              setBusy(false);
            }
          }

          async function reset() {
            setBusy(true);
            setMessage('');
            try {
              const res = await api('reset');
              setDraft(res.settings);
              setStatus(res);
              setMessage('Restored defaults.');
            } catch (err) {
              setMessage(err.message);
            } finally {
              setBusy(false);
            }
          }

          const numField = (key, label, min, max, step, help, scale = 1) =>
            h(
              'label',
              { style: { display: 'grid', gap: 4 } },
              h('span', { style: { fontWeight: 500 } }, label),
              h('input', {
                type: 'number',
                min,
                max,
                step,
                value: scale === 1 ? draft[key] : Math.round(draft[key] * scale * 10) / 10,
                onChange: (e) => {
                  const val = Number(e.target.value);
                  setDraft({ ...draft, [key]: scale === 1 ? val : val / scale });
                },
              }),
              h('small', { style: { opacity: 0.78 } }, help),
            );

          const checkField = (key, label, help) =>
            h(
              'label',
              { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
              h('input', {
                type: 'checkbox',
                checked: !!draft[key],
                onChange: (e) => setDraft({ ...draft, [key]: e.target.checked }),
              }),
              h(
                'span',
                { style: { display: 'grid', gap: 2 } },
                h('span', { style: { fontWeight: 500 } }, label),
                h('small', { style: { opacity: 0.78 } }, help),
              ),
            );

          return h(
            'section',
            {
              style: {
                marginTop: 16,
                padding: 16,
                border: '1px solid var(--dsw-alias-settings-card-stroke)',
                borderRadius: 12,
                display: 'grid',
                gap: 12,
              },
            },
            h('h3', { style: { margin: 0 } }, 'Headroom Compaction'),
            h(
              'p',
              { style: { margin: 0, opacity: 0.85 } },
              'Triggers by remaining headroom before max context (auto-clamped on smaller windows). Protects the newest tail verbatim, tries tool-result pruning in older history first, and escalates to summarizing the oldest half while pruning the newer half.',
            ),
            draft &&
              h(
                'div',
                { style: { display: 'grid', gap: 10 } },
                numField(
                  'compactHeadroomTokens',
                  'Hard compaction headroom (tokens before context limit)',
                  1024,
                  16777216,
                  1024,
                  'Triggers compaction when remaining tokens fall to or below this headroom (clamped to <=35% of small windows).',
                ),
                numField(
                  'speculativeHeadroomTokens',
                  'Speculative pre-compaction headroom (tokens before limit)',
                  1024,
                  16777216,
                  1024,
                  'Starts background pre-compaction early when remaining tokens fall below this threshold.',
                ),
                numField(
                  'retainVerbatimRatio',
                  'Keep newest history verbatim (% of active context)',
                  5,
                  85,
                  1,
                  'Protected tail is never pruned and never compacted (default 40%).',
                  100,
                ),
                numField(
                  'pruneMinReductionRatio',
                  'Prune-only fast-path target (% reduction of older region)',
                  10,
                  100,
                  5,
                  'If pruning oversized tool results in the older region cuts it by at least this %, skip LLM summarization (default 50%).',
                  100,
                ),
                checkField(
                  'enableSpeculative',
                  'Enable speculative background pre-compaction',
                  'Runs concurrently on cloud & multi-slot local models, or idle-only between turns on 1x local models.',
                ),
                checkField(
                  'prewarmLocalKv',
                  'Pre-warm KV cache on multi-slot local models',
                  'Best-effort 1-token prefix warm on multi-slot Basalt profiles only (never runs on cloud APIs or 1x models).',
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, marginTop: 4 } },
                  h(
                    'button',
                    { disabled: busy, onClick: save },
                    busy ? 'Saving…' : 'Save compaction settings',
                  ),
                  h(
                    'button',
                    { disabled: busy, onClick: reset },
                    'Reset defaults',
                  ),
                ),
              ),
            status?.integration &&
              h(
                'small',
                { style: { opacity: 0.78 } },
                `Active preset compactors coordinated: ${status.integration.managedPresetCompactors} ` +
                  `(conflicts: ${status.integration.conflictingAutomaticCompactors}, ` +
                  `speculative drafts: ${status.speculative?.length || 0})`,
              ),
            status?.pruneTracking?.length > 0 &&
              h(
                'div',
                { style: { display: 'grid', gap: 4 } },
                ...status.pruneTracking.slice(-3).map((t) =>
                  h(
                    'small',
                    { key: t.sessionId + ':' + t.updatedAt, style: { opacity: 0.78 } },
                    `[prune-track] ${Math.round(t.projectedPruneRatio * 100)}% prunable at full ` +
                      `(${t.prunableTokens}/${t.olderBudgetAtFull} tok) — ` +
                      `${t.pruneWillSuffice ? 'prune-only sufficient' : 'summary needed at trigger'}`,
                  ),
                ),
              ),
            status?.recent?.length > 0 &&
              h(
                'div',
                { style: { display: 'grid', gap: 4 } },
                ...status.recent.slice(-3).map((item) =>
                  h(
                    'small',
                    { key: item.sessionId + ':' + item.timestamp, style: { opacity: 0.78 } },
                    `[${item.action}] ${item.savedTokens ? `saved ~${item.savedTokens} tok` : item.shadowedTokens ? `compacted ~${item.shadowedTokens} tok` : item.mode || ''}`,
                  ),
                ),
              ),
            message && h('p', { role: 'status', style: { margin: 0 } }, message),
          );
        }

        ctx.slots.inject('settings.models.footer', () =>
          ctx.slots.register(
            { name: 'settings.models.footer', id: 'dsh-context-manager', order: 4 },
            HeadroomCard,
          ),
        );
      },
    };
  },
});
