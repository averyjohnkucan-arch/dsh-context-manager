window.__ModuleLoader__.load({
  id: 'dsh-context-manager',
  factory(require) {
    const React = require('react');
    const { createElement: h, useEffect, useState, useSyncExternalStore } = React;

    const namespace = 'dsh-context-manager';
    const dictionaries = {
      en: {
        title: 'Context Manager',
        intro:
          '3-tier staged context compaction: dry-run tool pruning in the older zone first, escalating to warm-KV summarization of the bottom slice while keeping the newest tail verbatim.',
      },
      zh: {
        title: '上下文管理',
        intro:
          '三层分阶段上下文压缩：优先对较早历史执行工具结果裁剪，不足目标时在热 KV 前缀上摘要最旧部分，始终完整保留最新上下文。',
      },
    };

    const PRUNE_MARKER_POINTS = 40;
    const FALLBACK_WINDOWS = [
      { key: 'preset:131072', label: '128K window (preset)', contextWindow: 131072, defaultMaxTokens: null },
      { key: 'preset:262144', label: '262K window (preset)', contextWindow: 262144, defaultMaxTokens: null },
      { key: 'preset:524288', label: '500K window (preset)', contextWindow: 524288, defaultMaxTokens: null },
      { key: 'preset:1048576', label: '1M window (preset)', contextWindow: 1048576, defaultMaxTokens: null },
    ];

    const css = `
.dcm { width: 100%; min-width: 0; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; display: grid; gap: 16px; }
.dcm * { box-sizing: border-box; }
.dcm h2 { font-size: 18px; line-height: 1.3; margin: 0 0 4px; }
.dcm h3 { font-size: 14px; font-weight: 600; line-height: 1.35; margin: 0 0 4px; }
.dcm p { margin: 0; line-height: 1.45; }
.dcm-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dcm-card { padding: 14px 16px; border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1)); border-radius: 10px; background: var(--dsw-alias-bg-base); display: grid; gap: 12px; }
.dcm-preview-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.dcm-preview-row select { font: inherit; font-size: 13px; color: inherit; background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 5px 8px; min-height: 32px; max-width: 100%; }
.dcm-bar-wrap { display: grid; gap: 8px; }
.dcm-bar-track { position: relative; height: 22px; width: 100%; border-radius: 6px; overflow: hidden; display: flex; border: 1px solid var(--dsw-alias-border-l1); background: rgba(127,127,127,0.10); }
.dcm-seg { height: 100%; transition: width 120ms ease; }
.dcm-seg-sum { background: #7c5cff; }
.dcm-seg-prune { background: #d9822b; }
.dcm-seg-verbatim { background: var(--dsw-alias-state-business-primary, #3b82f6); }
.dcm-seg-reserve { background: repeating-linear-gradient(-45deg, rgba(127,127,127,0.16), rgba(127,127,127,0.16) 5px, rgba(127,127,127,0.06) 5px, rgba(127,127,127,0.06) 10px); }
.dcm-markers { position: relative; height: 18px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dcm-marker { position: absolute; top: 0; transform: translateX(-50%); white-space: nowrap; }
.dcm-legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dcm-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.dcm-dot { width: 10px; height: 10px; border-radius: 3px; display: inline-block; flex: none; }
.dcm-field { display: grid; gap: 5px; }
.dcm-field-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 12px; }
.dcm-field-label { font-weight: 500; font-size: 13px; }
.dcm-readout { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dcm-slider-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; }
.dcm-slider-row input[type="range"] { width: 100%; accent-color: var(--dsw-alias-state-business-primary, #3b82f6); margin: 0; }
.dcm-num { font: inherit; font-size: 13px; font-variant-numeric: tabular-nums; color: inherit; background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 4px 8px; width: 112px; min-height: 30px; }
.dcm-num-wide { width: 128px; }
.dcm-check { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
.dcm-check input[type="checkbox"] { margin-top: 3px; accent-color: var(--dsw-alias-state-business-primary, #3b82f6); }
.dcm-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 640px) { .dcm-grid-3 { grid-template-columns: 1fr; } .dcm-slider-row { grid-template-columns: 1fr; } }
.dcm-badge { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); margin-left: 6px; font-weight: 400; }
.dcm-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dcm button { font: inherit; font-size: 13px; color: inherit; background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 6px 12px; min-height: 32px; cursor: pointer; }
.dcm button.dcm-primary { background: var(--dsw-alias-state-business-primary, #3b82f6); border-color: transparent; color: #fff; font-weight: 500; }
.dcm button:disabled { opacity: 0.55; cursor: default; }
.dcm :is(button, input, select):focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b82f6); outline-offset: 2px; }
.dcm-error { color: var(--dsw-alias-state-error-primary, #dc2626); font-size: 12px; }
.dcm-status { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dcm-details summary { cursor: pointer; font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.dcm-details-body { margin-top: 10px; display: grid; gap: 10px; }
.dcm-diag { display: grid; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
`;

    function fmtTok(tokens) {
      const n = Math.max(0, Math.round(Number(tokens) || 0));
      if (n >= 1000000) return `~${(n / 1000000).toFixed(2)}M tok`;
      if (n >= 10000) return `~${(n / 1000).toFixed(1)}K tok`;
      if (n >= 1000) return `~${(n / 1000).toFixed(2)}K tok`;
      return `~${n} tok`;
    }

    function clamp(val, min, max) {
      return Math.max(min, Math.min(max, val));
    }

    function computePreview(draft, contextWindow, modelMaxTokens) {
      const minTrigger = Math.floor(contextWindow * 0.50);
      const maxTrigger = Math.floor(contextWindow * 0.95);
      const rawTrigger =
        draft.triggerMode === 'output-tokens'
          ? clamp(contextWindow - draft.outputReserveTokens, minTrigger, maxTrigger)
          : Math.floor(contextWindow * (draft.triggerPercent / 100));

      let triggerTokens = rawTrigger;
      let modelCapApplied = false;
      if (
        draft.honorModelMaxTokens &&
        Number.isInteger(modelMaxTokens) &&
        modelMaxTokens > 0 &&
        modelMaxTokens < contextWindow * 0.5
      ) {
        const capTrigger = Math.max(minTrigger, contextWindow - modelMaxTokens);
        if (capTrigger < triggerTokens) {
          triggerTokens = capTrigger;
          modelCapApplied = true;
        }
      }

      const outputReserveTokens = contextWindow - triggerTokens;
      const effectiveTriggerPct = (triggerTokens / contextWindow) * 100;
      const minGap = Math.max(1024, Math.floor(contextWindow * 0.05));
      const targetTokens = Math.min(
        Math.floor(contextWindow * (draft.targetPercent / 100)),
        Math.max(1024, triggerTokens - minGap),
      );
      const pruneZoneTokens = Math.min(
        Math.floor(contextWindow * (draft.pruneZonePercent / 100)),
        Math.max(0, triggerTokens - minGap),
      );
      const verbatimTokens = Math.max(0, triggerTokens - pruneZoneTokens);
      const specLeadTokens = Math.floor(contextWindow * (draft.speculativeLeadPercent / 100));
      const specTriggerTokens = Math.max(
        targetTokens,
        Math.min(triggerTokens - 1, triggerTokens - specLeadTokens),
      );

      // Approximate Stage 2 summarized slice: bottom `summarizePercent%` of active context, capped at pruneZone.
      const approxSummarizeTokens = Math.min(
        pruneZoneTokens,
        Math.floor(triggerTokens * (draft.summarizePercent / 100)),
      );
      const approxMiddlePrunedTokens = Math.max(0, pruneZoneTokens - approxSummarizeTokens);

      return {
        contextWindow,
        triggerTokens,
        outputReserveTokens,
        effectiveTriggerPct,
        modelCapApplied,
        targetTokens,
        targetPct: (targetTokens / contextWindow) * 100,
        pruneZoneTokens,
        pruneZonePct: (pruneZoneTokens / contextWindow) * 100,
        verbatimTokens,
        verbatimPct: (verbatimTokens / contextWindow) * 100,
        specTriggerTokens,
        specTriggerPct: (specTriggerTokens / contextWindow) * 100,
        approxSummarizeTokens,
        approxSummarizePct: (approxSummarizeTokens / contextWindow) * 100,
        approxMiddlePrunedTokens,
        approxMiddlePrunedPct: (approxMiddlePrunedTokens / contextWindow) * 100,
        reservePct: (outputReserveTokens / contextWindow) * 100,
      };
    }

    function ContextManagerPage({ locale, t }) {
      useSyncExternalStore(
        (listener) => (locale?.subscribe ? locale.subscribe(listener) : () => {}),
        () => (locale?.getSnapshot ? locale.getSnapshot() : 'en'),
      );

      const [draft, setDraft] = useState(null);
      const [status, setStatus] = useState(null);
      const [selectedWindowKey, setSelectedWindowKey] = useState('');
      const [outputLimitText, setOutputLimitText] = useState(null);
      const [message, setMessage] = useState('');
      const [errorMsg, setErrorMsg] = useState('');
      const [busy, setBusy] = useState(false);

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
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        return data.result;
      }

      useEffect(() => {
        let alive = true;
        api('list')
          .then((res) => {
            if (!alive) return;
            setDraft(res.settings);
            setStatus(res);
            if (res.models?.length > 0) {
              const first = res.models[0];
              setSelectedWindowKey(`model:${first.provider}/${first.model}`);
            } else {
              setSelectedWindowKey('preset:262144');
            }
          })
          .catch((err) => {
            if (alive) setErrorMsg(err.message);
          });
        return () => {
          alive = false;
        };
      }, []);

      const windowOptions = [
        ...(status?.models || []).map((m) => ({
          key: `model:${m.provider}/${m.model}`,
          label: `${m.providerName} · ${m.name} (${Math.round(m.contextWindow / 1024)}K)`,
          contextWindow: m.contextWindow,
          defaultMaxTokens: m.defaultMaxTokens,
        })),
        ...FALLBACK_WINDOWS,
      ];

      const activeWindow =
        windowOptions.find((w) => w.key === selectedWindowKey) || FALLBACK_WINDOWS[1];

      const pruneBudgetError =
        draft &&
        draft.pruneHeadChars + PRUNE_MARKER_POINTS + draft.pruneTailChars >
          draft.pruneThresholdChars
          ? `Keep before (${draft.pruneHeadChars}) + marker (${PRUNE_MARKER_POINTS}) + keep after (${draft.pruneTailChars}) exceeds threshold (${draft.pruneThresholdChars}).`
          : '';

      const updateDraft = (patch) => {
        setMessage('');
        setErrorMsg('');
        setDraft((prev) => ({ ...prev, ...patch }));
      };

      const onTriggerSlider = (pct) => {
        setOutputLimitText(null);
        const triggerPercent = clamp(Math.round(pct), 50, 95);
        const impliedReserve = clamp(
          activeWindow.contextWindow - Math.floor(activeWindow.contextWindow * (triggerPercent / 100)),
          1024,
          16777216,
        );
        const targetPercent = Math.min(draft.targetPercent, triggerPercent - 1);
        const pruneZonePercent = Math.min(draft.pruneZonePercent, triggerPercent - 5);
        updateDraft({
          triggerMode: 'percent',
          triggerPercent,
          outputReserveTokens: impliedReserve,
          targetPercent,
          pruneZonePercent,
        });
      };

      const applyOutputLimitTokens = (tokens) => {
        const outputReserveTokens = clamp(Math.round(tokens), 1024, 16777216);
        const derivedPct = clamp(
          Math.round(((activeWindow.contextWindow - outputReserveTokens) / activeWindow.contextWindow) * 100),
          50,
          95,
        );
        const targetPercent = Math.min(draft.targetPercent, derivedPct - 1);
        const pruneZonePercent = Math.min(draft.pruneZonePercent, derivedPct - 5);
        updateDraft({
          triggerMode: 'output-tokens',
          outputReserveTokens,
          triggerPercent: derivedPct,
          targetPercent,
          pruneZonePercent,
        });
      };

      const onOutputLimitInput = (rawVal) => {
        setOutputLimitText(rawVal);
        const trimmed = String(rawVal).trim();
        if (trimmed === '') return;
        const tokens = Number(trimmed);
        if (Number.isFinite(tokens) && tokens >= 1024 && tokens <= 16777216) {
          applyOutputLimitTokens(tokens);
        }
      };

      const onOutputLimitBlur = () => {
        if (outputLimitText !== null) {
          const trimmed = String(outputLimitText).trim();
          const tokens = Number(trimmed);
          if (trimmed !== '' && Number.isFinite(tokens) && tokens > 0) {
            applyOutputLimitTokens(tokens);
          }
          setOutputLimitText(null);
        }
      };

      async function save() {
        if (!draft || pruneBudgetError) return;
        setOutputLimitText(null);
        setBusy(true);
        setMessage('');
        setErrorMsg('');
        try {
          const res = await api('configure', draft);
          setDraft(res.settings);
          setStatus(res);
          setMessage('Saved. Applies on the next step.');
        } catch (err) {
          setErrorMsg(err.message);
        } finally {
          setBusy(false);
        }
      }

      async function reset() {
        setOutputLimitText(null);
        setBusy(true);
        setMessage('');
        setErrorMsg('');
        try {
          const res = await api('reset');
          setDraft(res.settings);
          setStatus(res);
          setMessage('Restored default settings (85% trigger, 65% target, 50% prune, 33% summarize, 5% lead).');
        } catch (err) {
          setErrorMsg(err.message);
        } finally {
          setBusy(false);
        }
      }

      const preview = draft
        ? computePreview(draft, activeWindow.contextWindow, activeWindow.defaultMaxTokens)
        : null;

      const sliderTriggerDisplay = draft
        ? draft.triggerMode === 'output-tokens'
          ? clamp(
              Math.round(
                ((activeWindow.contextWindow - draft.outputReserveTokens) /
                  activeWindow.contextWindow) *
                  100,
              ),
              50,
              95,
            )
          : draft.triggerPercent
        : 85;

      const outputLimitInputDisplay = draft
        ? draft.triggerMode === 'output-tokens'
          ? draft.outputReserveTokens
          : Math.max(
              1024,
              activeWindow.contextWindow -
                Math.floor(activeWindow.contextWindow * (draft.triggerPercent / 100)),
            )
        : 32768;

      return h(
        'section',
        { className: 'dcm' },
        h('style', null, css),
        h(
          'header',
          null,
          h('h2', null, t('title')),
          h('p', { className: 'dcm-muted' }, t('intro')),
        ),
        !draft && !errorMsg && h('p', { className: 'dcm-muted' }, 'Loading context manager settings…'),
        errorMsg && !draft && h('p', { className: 'dcm-error', role: 'alert' }, errorMsg),
        draft &&
          preview &&
          h(
            React.Fragment,
            null,
            // Preview Model Selector + Live Stacked Bar
            h(
              'div',
              { className: 'dcm-card' },
              h(
                'div',
                { className: 'dcm-preview-row' },
                h(
                  'div',
                  null,
                  h('h3', null, 'Context Window Budget Preview'),
                  h(
                    'p',
                    { className: 'dcm-muted' },
                    'Approximate token counts scale live to the selected model window.',
                  ),
                ),
                h(
                  'select',
                  {
                    'aria-label': 'Preview model or context window',
                    value: activeWindow.key,
                    onChange: (e) => setSelectedWindowKey(e.target.value),
                  },
                  ...windowOptions.map((opt) =>
                    h('option', { key: opt.key, value: opt.key }, opt.label),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dcm-bar-wrap' },
                h(
                  'div',
                  { className: 'dcm-bar-track', 'aria-label': 'Stacked context budget visualization' },
                  h('div', {
                    className: 'dcm-seg dcm-seg-sum',
                    style: { width: `${preview.approxSummarizePct}%` },
                    title: `Stage 2 Summarized: ${Math.round(preview.approxSummarizePct)}% (${fmtTok(preview.approxSummarizeTokens)})`,
                  }),
                  h('div', {
                    className: 'dcm-seg dcm-seg-prune',
                    style: { width: `${preview.approxMiddlePrunedPct}%` },
                    title: `Tool-Pruned Middle: ${Math.round(preview.approxMiddlePrunedPct)}% (${fmtTok(preview.approxMiddlePrunedTokens)})`,
                  }),
                  h('div', {
                    className: 'dcm-seg dcm-seg-verbatim',
                    style: { width: `${preview.verbatimPct}%` },
                    title: `Verbatim Tail: ${Math.round(preview.verbatimPct)}% (${fmtTok(preview.verbatimTokens)})`,
                  }),
                  h('div', {
                    className: 'dcm-seg dcm-seg-reserve',
                    style: { width: `${preview.reservePct}%` },
                    title: `Output Reserve: ${Math.round(preview.reservePct)}% (${fmtTok(preview.outputReserveTokens)})`,
                  }),
                ),
                h(
                  'div',
                  { className: 'dcm-markers' },
                  h(
                    'span',
                    {
                      className: 'dcm-marker',
                      style: { left: `${clamp(preview.targetPct, 8, 92)}%` },
                    },
                    `▲ Target ${Math.round(preview.targetPct)}%`,
                  ),
                  draft.enableSpeculative &&
                    h(
                      'span',
                      {
                        className: 'dcm-marker',
                        style: { left: `${clamp(preview.specTriggerPct, 8, 92)}%` },
                      },
                      `▲ Spec ${Math.round(preview.specTriggerPct)}%`,
                    ),
                  h(
                    'span',
                    {
                      className: 'dcm-marker',
                      style: { left: `${clamp(preview.effectiveTriggerPct, 8, 92)}%` },
                    },
                    `▲ Trigger ${Math.round(preview.effectiveTriggerPct)}%`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-legend' },
                  h(
                    'span',
                    { className: 'dcm-legend-item' },
                    h('span', { className: 'dcm-dot dcm-seg-sum' }),
                    `Summarized ${Math.round(preview.approxSummarizePct)}% (${fmtTok(preview.approxSummarizeTokens)})`,
                  ),
                  h(
                    'span',
                    { className: 'dcm-legend-item' },
                    h('span', { className: 'dcm-dot dcm-seg-prune' }),
                    `Pruned ${Math.round(preview.approxMiddlePrunedPct)}% (${fmtTok(preview.approxMiddlePrunedTokens)})`,
                  ),
                  h(
                    'span',
                    { className: 'dcm-legend-item' },
                    h('span', { className: 'dcm-dot dcm-seg-verbatim' }),
                    `Verbatim ${Math.round(preview.verbatimPct)}% (${fmtTok(preview.verbatimTokens)})`,
                  ),
                  h(
                    'span',
                    { className: 'dcm-legend-item' },
                    h('span', { className: 'dcm-dot dcm-seg-reserve' }),
                    `Output reserve ${Math.round(preview.reservePct)}% (${fmtTok(preview.outputReserveTokens)})`,
                  ),
                ),
              ),
            ),

            // Card 1: Thresholds & 3-Tier Staging
            h(
              'div',
              { className: 'dcm-card' },
              h('h3', null, 'Compaction Thresholds & Staging'),

              // Trigger slider + right-hand output limit token field
              h(
                'div',
                { className: 'dcm-field' },
                h(
                  'div',
                  { className: 'dcm-field-head' },
                  h(
                    'span',
                    { className: 'dcm-field-label' },
                    'Compaction trigger & output limit',
                    h(
                      'span',
                      { className: 'dcm-badge' },
                      draft.triggerMode === 'output-tokens' ? 'window − output limit' : '% of window',
                    ),
                  ),
                  h(
                    'span',
                    { className: 'dcm-readout' },
                    `${Math.round(preview.effectiveTriggerPct)}% · ${fmtTok(preview.triggerTokens)} (reserve ${fmtTok(preview.outputReserveTokens)})`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-slider-row' },
                  h('input', {
                    type: 'range',
                    'aria-label': 'Compaction trigger percent',
                    min: 50,
                    max: 95,
                    step: 1,
                    value: sliderTriggerDisplay,
                    onChange: (e) => onTriggerSlider(Number(e.target.value)),
                  }),
                  h(
                    'label',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
                    h('span', { className: 'dcm-muted' }, 'Output limit'),
                    h('input', {
                      type: 'number',
                      className: 'dcm-num dcm-num-wide',
                      'aria-label': 'Output limit tokens',
                      min: 1024,
                      max: 16777216,
                      step: 1024,
                      value: outputLimitText !== null ? outputLimitText : outputLimitInputDisplay,
                      onFocus: () => setOutputLimitText(String(outputLimitInputDisplay)),
                      onChange: (e) => onOutputLimitInput(e.target.value),
                      onBlur: onOutputLimitBlur,
                    }),
                  ),
                ),
                h(
                  'small',
                  { className: 'dcm-muted' },
                  'Slide to set a percentage trigger (default 85%), or type an explicit output token limit on the right (trigger = context − output limit).',
                ),
              ),

              h(
                'label',
                { className: 'dcm-check' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.honorModelMaxTokens),
                  onChange: (e) => updateDraft({ honorModelMaxTokens: e.target.checked }),
                }),
                h(
                  'span',
                  null,
                  h('span', { className: 'dcm-field-label' }, 'Honor model max output cap (when < 50% of window)'),
                  h(
                    'p',
                    { className: 'dcm-muted' },
                    preview.modelCapApplied
                      ? `Active on this model: capped trigger to ${Math.round(preview.effectiveTriggerPct)}% to preserve ${fmtTok(activeWindow.defaultMaxTokens)} max output.`
                      : 'Reserves at least the model’s declared max output tokens while ignoring bogus maxTokens = contextWindow declarations.',
                  ),
                ),
              ),

              // Compaction target slider
              h(
                'div',
                { className: 'dcm-field' },
                h(
                  'div',
                  { className: 'dcm-field-head' },
                  h('span', { className: 'dcm-field-label' }, 'Compaction target (fullness after compaction)'),
                  h(
                    'span',
                    { className: 'dcm-readout' },
                    `${draft.targetPercent}% · ${fmtTok(preview.targetTokens)}`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-slider-row' },
                  h('input', {
                    type: 'range',
                    'aria-label': 'Compaction target percent',
                    min: 20,
                    max: Math.max(20, draft.triggerPercent - 1),
                    step: 1,
                    value: draft.targetPercent,
                    onChange: (e) => updateDraft({ targetPercent: Number(e.target.value) }),
                  }),
                  h('span', { className: 'dcm-readout' }, `${draft.targetPercent}%`),
                ),
                h(
                  'small',
                  { className: 'dcm-muted' },
                  'Stage 1 dry-run tool pruning is accepted with 0 LLM calls whenever it brings context to or below this target (default 65%).',
                ),
              ),

              // Tool-prune zone slider
              h(
                'div',
                { className: 'dcm-field' },
                h(
                  'div',
                  { className: 'dcm-field-head' },
                  h('span', { className: 'dcm-field-label' }, 'Tool-prune zone (older history)'),
                  h(
                    'span',
                    { className: 'dcm-readout' },
                    `${draft.pruneZonePercent}% · ${fmtTok(preview.pruneZoneTokens)} (${Math.round(preview.verbatimPct)}% / ${fmtTok(preview.verbatimTokens)} kept verbatim)`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-slider-row' },
                  h('input', {
                    type: 'range',
                    'aria-label': 'Tool-prune zone percent',
                    min: 10,
                    max: Math.max(10, draft.triggerPercent - 5),
                    step: 1,
                    value: draft.pruneZonePercent,
                    onChange: (e) => updateDraft({ pruneZonePercent: Number(e.target.value) }),
                  }),
                  h('span', { className: 'dcm-readout' }, `${draft.pruneZonePercent}%`),
                ),
                h(
                  'small',
                  { className: 'dcm-muted' },
                  'Bottom 50% by default gets tool-pruned; the newest ~35% above it stays completely verbatim and untouched.',
                ),
              ),

              // Summarize after prune slider
              h(
                'div',
                { className: 'dcm-field' },
                h(
                  'div',
                  { className: 'dcm-field-head' },
                  h('span', { className: 'dcm-field-label' }, 'Summarize after prune (Stage 2 fallback)'),
                  h(
                    'span',
                    { className: 'dcm-readout' },
                    `${draft.summarizePercent}% of remaining · ${fmtTok(preview.approxSummarizeTokens)}`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-slider-row' },
                  h('input', {
                    type: 'range',
                    'aria-label': 'Summarize after prune percent',
                    min: 10,
                    max: 80,
                    step: 1,
                    value: draft.summarizePercent,
                    onChange: (e) => updateDraft({ summarizePercent: Number(e.target.value) }),
                  }),
                  h('span', { className: 'dcm-readout' }, `${draft.summarizePercent}%`),
                ),
                h(
                  'small',
                  { className: 'dcm-muted' },
                  'If dry-run tool pruning cannot reach target, summarizes the bottom slice FIRST on the warm KV prefix, then prunes the middle tier (default 33%).',
                ),
              ),

              h(
                'label',
                { className: 'dcm-check' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.compactOnTurnEnd),
                  onChange: (e) => updateDraft({ compactOnTurnEnd: e.target.checked }),
                }),
                h(
                  'span',
                  null,
                  h('span', { className: 'dcm-field-label' }, 'Compact when a turn finishes above trigger'),
                  h(
                    'p',
                    { className: 'dcm-muted' },
                    'Runs compaction automatically as soon as the final step of a turn finishes at or above the trigger threshold.',
                  ),
                ),
              ),
            ),

            // Card 2: Per-Tool-Call Pruning
            h(
              'div',
              { className: 'dcm-card' },
              h('h3', null, 'Per-Tool-Call Pruning'),
              h(
                'p',
                { className: 'dcm-muted' },
                'Controls how oversized tool outputs inside the prune zone are middle-trimmed (keeps head + tail with a prune marker).',
              ),
              h(
                'div',
                { className: 'dcm-grid-3' },
                h(
                  'label',
                  { className: 'dcm-field' },
                  h('span', { className: 'dcm-field-label' }, 'Prune outputs longer than (chars)'),
                  h('input', {
                    type: 'number',
                    className: 'dcm-num',
                    style: { width: '100%' },
                    min: 256,
                    max: 4194304,
                    step: 256,
                    value: draft.pruneThresholdChars,
                    onChange: (e) => updateDraft({ pruneThresholdChars: Math.round(Number(e.target.value) || 0) }),
                  }),
                  h('small', { className: 'dcm-muted' }, `${fmtTok(draft.pruneThresholdChars / 4)}`),
                ),
                h(
                  'label',
                  { className: 'dcm-field' },
                  h('span', { className: 'dcm-field-label' }, 'Keep before / head (chars)'),
                  h('input', {
                    type: 'number',
                    className: 'dcm-num',
                    style: { width: '100%' },
                    min: 0,
                    max: 4194304,
                    step: 256,
                    value: draft.pruneHeadChars,
                    onChange: (e) => updateDraft({ pruneHeadChars: Math.round(Number(e.target.value) || 0) }),
                  }),
                  h('small', { className: 'dcm-muted' }, `${fmtTok(draft.pruneHeadChars / 4)}`),
                ),
                h(
                  'label',
                  { className: 'dcm-field' },
                  h('span', { className: 'dcm-field-label' }, 'Keep after / tail (chars)'),
                  h('input', {
                    type: 'number',
                    className: 'dcm-num',
                    style: { width: '100%' },
                    min: 0,
                    max: 4194304,
                    step: 256,
                    value: draft.pruneTailChars,
                    onChange: (e) => updateDraft({ pruneTailChars: Math.round(Number(e.target.value) || 0) }),
                  }),
                  h('small', { className: 'dcm-muted' }, `${fmtTok(draft.pruneTailChars / 4)}`),
                ),
              ),
              pruneBudgetError && h('p', { className: 'dcm-error', role: 'alert' }, pruneBudgetError),
            ),

            // Card 3: Speculative Pre-Compaction & Advanced
            h(
              'div',
              { className: 'dcm-card' },
              h('h3', null, 'Speculative Pre-Compaction'),
              h(
                'label',
                { className: 'dcm-check' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(draft.enableSpeculative),
                  onChange: (e) => updateDraft({ enableSpeculative: e.target.checked }),
                }),
                h(
                  'span',
                  null,
                  h('span', { className: 'dcm-field-label' }, 'Enable speculative background pre-compaction'),
                  h(
                    'p',
                    { className: 'dcm-muted' },
                    'Pre-summarizes the bottom slice early only when dry-run tool pruning will not reach target. Concurrent on cloud & multi-slot Basalt; idle-only on 1x local models.',
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dcm-field', style: { opacity: draft.enableSpeculative ? 1 : 0.55 } },
                h(
                  'div',
                  { className: 'dcm-field-head' },
                  h('span', { className: 'dcm-field-label' }, 'Speculative lead before trigger'),
                  h(
                    'span',
                    { className: 'dcm-readout' },
                    `${draft.speculativeLeadPercent}% early → starts at ${Math.round(preview.specTriggerPct)}% · ${fmtTok(preview.specTriggerTokens)}`,
                  ),
                ),
                h(
                  'div',
                  { className: 'dcm-slider-row' },
                  h('input', {
                    type: 'range',
                    'aria-label': 'Speculative lead percent',
                    min: 1,
                    max: 25,
                    step: 1,
                    disabled: !draft.enableSpeculative,
                    value: draft.speculativeLeadPercent,
                    onChange: (e) => updateDraft({ speculativeLeadPercent: Number(e.target.value) }),
                  }),
                  h('span', { className: 'dcm-readout' }, `${draft.speculativeLeadPercent}%`),
                ),
              ),
              h(
                'label',
                { className: 'dcm-check', style: { opacity: draft.enableSpeculative ? 1 : 0.55 } },
                h('input', {
                  type: 'checkbox',
                  disabled: !draft.enableSpeculative,
                  checked: Boolean(draft.prewarmLocalKv),
                  onChange: (e) => updateDraft({ prewarmLocalKv: e.target.checked }),
                }),
                h(
                  'span',
                  null,
                  h('span', { className: 'dcm-field-label' }, 'Pre-warm KV cache on multi-slot local models'),
                  h(
                    'p',
                    { className: 'dcm-muted' },
                    'Best-effort 1-token prefix warm on multi-slot Basalt profiles only (never runs on cloud APIs or 1x local models).',
                  ),
                ),
              ),
              h(
                'details',
                { className: 'dcm-details' },
                h('summary', null, 'Advanced limits'),
                h(
                  'div',
                  { className: 'dcm-details-body' },
                  h(
                    'div',
                    { className: 'dcm-grid-3' },
                    h(
                      'label',
                      { className: 'dcm-field' },
                      h('span', { className: 'dcm-field-label' }, 'Summary max tokens'),
                      h('input', {
                        type: 'number',
                        className: 'dcm-num',
                        style: { width: '100%' },
                        min: 512,
                        max: 65536,
                        step: 512,
                        value: draft.summaryMaxTokens,
                        onChange: (e) => updateDraft({ summaryMaxTokens: Math.round(Number(e.target.value) || 0) }),
                      }),
                    ),
                    h(
                      'label',
                      { className: 'dcm-field' },
                      h('span', { className: 'dcm-field-label' }, 'Max escalation passes'),
                      h('input', {
                        type: 'number',
                        className: 'dcm-num',
                        style: { width: '100%' },
                        min: 1,
                        max: 8,
                        step: 1,
                        value: draft.maxCompactionPasses,
                        onChange: (e) => updateDraft({ maxCompactionPasses: Math.round(Number(e.target.value) || 1) }),
                      }),
                    ),
                    h(
                      'label',
                      { className: 'dcm-field' },
                      h('span', { className: 'dcm-field-label' }, 'Max overflow retries'),
                      h('input', {
                        type: 'number',
                        className: 'dcm-num',
                        style: { width: '100%' },
                        min: 0,
                        max: 8,
                        step: 1,
                        value: draft.maxOverflowRetries,
                        onChange: (e) => updateDraft({ maxOverflowRetries: Math.round(Number(e.target.value) || 0) }),
                      }),
                    ),
                  ),
                ),
              ),
            ),

            // Actions & Live Diagnostics
            h(
              'div',
              { className: 'dcm-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dcm-primary',
                  disabled: busy || Boolean(pruneBudgetError),
                  onClick: save,
                },
                busy ? 'Saving…' : 'Save settings',
              ),
              h(
                'button',
                { type: 'button', disabled: busy, onClick: reset },
                'Reset defaults',
              ),
              message && h('span', { className: 'dcm-status', role: 'status' }, message),
              errorMsg && h('span', { className: 'dcm-error', role: 'alert' }, errorMsg),
            ),

            status?.integration &&
              h(
                'div',
                { className: 'dcm-diag' },
                h(
                  'div',
                  null,
                  `Coordinated preset compactors: ${status.integration.managedPresetCompactors} · ` +
                    `Conflicts: ${status.integration.conflictingAutomaticCompactors} · ` +
                    `Speculative drafts: ${status.speculative?.length || 0}`,
                ),
                ...(status.recent || []).slice(-3).map((item) =>
                  h(
                    'div',
                    { key: `${item.sessionId}:${item.timestamp}` },
                    `[${item.action}] ${
                      item.savedTokens
                        ? `saved ${fmtTok(item.savedTokens)}`
                        : item.shadowedTokens
                          ? `compacted ${fmtTok(item.shadowedTokens)}`
                          : item.mode || ''
                    }${item.tokensAfter ? ` → ${fmtTok(item.tokensAfter)}` : ''}`,
                  ),
                ),
              ),
          ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        let t = (key) => dictionaries.en[key] || key;
        if (ctx.locale?.register && ctx.locale?.bind) {
          ctx.effect(() => ctx.locale.register(namespace, dictionaries));
          t = ctx.locale.bind(namespace);
        }
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-context-manager',
              order: 66,
              label: () => t('title'),
            },
            () => h(ContextManagerPage, { locale: ctx.locale, t }),
          ),
        );
      },
    };
  },
});
