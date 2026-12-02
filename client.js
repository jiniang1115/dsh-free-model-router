/**
 * The browser half: a settings page that shows what the router is doing.
 *
 * The Host half knows the things a user actually wants to see — which lanes
 * are awake, which one is cooling down and why, how many models each lane
 * serves — and it cannot draw them. This half draws them, and it asks the
 * Host over the plugin's own HTTP route rather than reaching into the
 * router's memory.
 *
 * The page is registered on `settings.section`, so it appears as its own
 * entry in Settings. Nothing here imports a Harness Client package: the
 * controls are plain elements styled with the host's theme tokens, which is
 * what keeps the page looking like the rest of the app in both themes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-free-model-router',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** The locale namespace this page's dictionary lives under. */
    const NAMESPACE = 'settings.freeModelRouter';

    /** The Host route this page talks to. */
    const HOST = '/_dsh/free-model-router';

    /**
     * The page's dictionary.
     *
     * Every visible string is here, so the page reads in the host's language
     * without the plugin shipping a translation of its own.
     */
    const DICTIONARY = {
      en: {
        nav: 'Free model router',
        title: 'Free model router',
        subtitle: 'One model name, several keyless free lanes. When a lane runs out of quota, the next one answers.',
        lanes: 'Lanes',
        lane: 'Lane',
        credential: 'Credential',
        models: 'Models',
        state: 'State',
        ready: 'Ready',
        cooling: 'Cooling down',
        exhausted: 'Quota spent',
        unknown: 'Not tried yet',
        lastError: 'Last refusal',
        totalModels: 'models in the catalog',
        anonymous: 'no credential needed',
        account: 'account needed',
        credentialMissing: 'no credential — the lane is skipped',
        credentialPresent: 'configured',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        failed: 'The router did not answer.',
        sticky: 'answered last',
        usage: 'Turns routed',
        success: 'answered',
        failure: 'refused',
      },
      zh: {
        nav: '免费模型路由器',
        title: '免费模型路由器',
        subtitle: '一个模型名，多条免密免费通道。某条通道额度耗尽时，下一条自动接手。',
        lanes: '通道',
        lane: '通道',
        credential: '凭据',
        models: '模型',
        state: '状态',
        ready: '可用',
        cooling: '冷却中',
        exhausted: '额度已尽',
        unknown: '尚未尝试',
        lastError: '最近一次拒绝',
        totalModels: '个模型在目录里',
        anonymous: '无需凭据',
        account: '需要账号',
        credentialMissing: '没有凭据 —— 该通道会被跳过',
        credentialPresent: '已配置',
        refresh: '刷新',
        refreshing: '刷新中…',
        failed: '路由器没有响应。',
        sticky: '上一轮回答的通道',
        usage: '已路由轮次',
        success: '回答成功',
        failure: '被拒绝',
      },
    };

    /** The styles, in one place. Only theme tokens and layout are used. */
    const STYLE = `
.fmr-page{display:flex;flex-direction:column;gap:16px;max-width:960px}
.fmr-head{display:flex;flex-direction:column;gap:6px}
.fmr-title{font-size:18px;font-weight:600;color:var(--dsw-alias-label-primary)}
.fmr-sub{font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.fmr-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.fmr-count{font-size:13px;color:var(--dsw-alias-label-secondary)}
.fmr-button{
  font:inherit;font-size:13px;padding:6px 12px;border-radius:8px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2);
  background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);
}
.fmr-button:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.fmr-button:disabled{opacity:.55;cursor:default}
.fmr-error{font-size:13px;color:var(--dsw-alias-state-error-primary)}
.fmr-table{
  display:flex;flex-direction:column;gap:1px;overflow:hidden;
  border:1px solid var(--dsw-alias-border-l1);border-radius:10px;
  background:var(--dsw-alias-border-l1);
}
.fmr-row{
  display:grid;grid-template-columns:minmax(140px,1.4fr) minmax(90px,.7fr) minmax(70px,.5fr) minmax(110px,1fr);
  gap:12px;align-items:center;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);
}
.fmr-head-row{
  background:var(--dsw-alias-bg-layer-2);
  font-size:12px;color:var(--dsw-alias-label-secondary);
}
.fmr-cell{min-width:0;display:flex;flex-direction:column;gap:2px}
.fmr-cell-title{font-size:13px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmr-cell-note{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmr-pill{
  display:inline-flex;align-items:center;gap:6px;align-self:flex-start;
  font-size:11px;padding:2px 8px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l1);
}
.fmr-pill-ready{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)}
.fmr-pill-cooling{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent)}
.fmr-pill-exhausted{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)}
.fmr-pill-idle{color:var(--dsw-alias-state-idle-primary)}
.fmr-dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.fmr-sticky{font-size:10px;color:var(--dsw-alias-brand-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 6px}
.fmr-empty{font-size:13px;color:var(--dsw-alias-label-secondary);padding:16px}
@media (max-width:720px){
  .fmr-row{grid-template-columns:1fr;gap:6px}
  .fmr-head-row{display:none}
}
`.trim();

    /** Read the Host's lane report. */
    async function readStatus() {
      const response = await fetch(`${HOST}/status`, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) {
        throw new Error(typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`);
      }
      return payload;
    }

    /**
     * One lane's row.
     *
     * The state comes from the Host's own verdict, not from a guess: a lane
     * that is cooling down says *why*, which is the whole point of looking.
     */
    function LaneRow({ lane, t }) {
      const state = lane.state ?? 'unknown';
      const pillClass = state === 'ready' ? 'fmr-pill fmr-pill-ready'
        : state === 'cooling' ? 'fmr-pill fmr-pill-cooling'
          : state === 'exhausted' ? 'fmr-pill fmr-pill-exhausted'
            : 'fmr-pill fmr-pill-idle';
      const stateText = state === 'ready' ? t('ready')
        : state === 'cooling' ? t('cooling')
          : state === 'exhausted' ? t('exhausted')
            : t('unknown');
      const credentialText = lane.credential === 'none' ? t('anonymous')
        : lane.credential === 'configured' ? t('credentialPresent')
          : t('credentialMissing');

      return h('div', { className: 'fmr-row' },
        h('div', { className: 'fmr-cell' },
          h('span', { className: 'fmr-cell-title' },
            lane.name ?? lane.id,
            lane.sticky === true ? h('span', { className: 'fmr-sticky', style: { marginLeft: '8px' } }, t('sticky')) : null),
          h('span', { className: 'fmr-cell-note' }, lane.lastError ?? '')),
        h('div', { className: 'fmr-cell' },
          h('span', { className: pillClass }, h('span', { className: 'fmr-dot' }), stateText)),
        h('div', { className: 'fmr-cell' },
          h('span', { className: 'fmr-cell-title' }, String(lane.models ?? 0)),
          h('span', { className: 'fmr-cell-note' }, t('models'))),
        h('div', { className: 'fmr-cell' },
          h('span', { className: 'fmr-cell-title' }, credentialText),
          h('span', { className: 'fmr-cell-note' },
            `${lane.successes ?? 0} ${t('success')} · ${lane.failures ?? 0} ${t('failure')}`)));
    }

    /**
     * The page.
     *
     * The seat asks a configuration entry for the view it wants: `summary`
     * renders the one-liner alone, `page` renders the whole thing. This is a
     * page — the lane table is the content — so the view is `page`.
     */
    function FreeRouterPage({ view }) {
      const [status, setStatus] = React.useState(null);
      const [error, setError] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [tick, setTick] = React.useState(0);

      const load = React.useCallback(async () => {
        setBusy(true);
        try {
          const payload = await readStatus();
          setStatus(payload);
          setError('');
        } catch (failure) {
          setError(failure?.message ?? String(failure));
        } finally {
          setBusy(false);
        }
      }, []);

      React.useEffect(() => { load(); }, [load, tick]);

      // The Host sends the dictionary resolved for the interface language; the
      // bundled one covers the first paint.
      const locale = status?.locale ?? DICTIONARY.en;
      const text = (key) => typeof locale?.[key] === 'string' ? locale[key] : DICTIONARY.en[key] ?? key;

      // The summary is the one-liner the seat shows on the list.
      if (view === 'summary') {
        return h('span', null, text('subtitle'));
      }

      return h('div', { className: 'fmr-page' },
        h('style', null, STYLE),
        h('div', { className: 'fmr-head' },
          h('span', { className: 'fmr-title' }, text('title')),
          h('span', { className: 'fmr-sub' }, text('subtitle'))),
        h('div', { className: 'fmr-bar' },
          h('button', {
            className: 'fmr-button',
            type: 'button',
            disabled: busy,
            onClick: () => setTick(value => value + 1),
          }, busy ? text('refreshing') : text('refresh')),
          status?.totalModels !== undefined
            ? h('span', { className: 'fmr-count' }, `${status.totalModels} ${text('totalModels')}`)
            : null),
        error ? h('div', { className: 'fmr-error' }, error) : null,
        h('div', { className: 'fmr-table' },
          h('div', { className: 'fmr-row fmr-head-row' },
            h('span', null, text('lane')),
            h('span', null, text('state')),
            h('span', null, text('models')),
            h('span', null, text('credential'))),
          status?.lanes?.length
            ? status.lanes.map(lane => h(LaneRow, { key: lane.id, lane, t: text }))
            : h('div', { className: 'fmr-empty' }, text('failed'))));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // The dictionary the page's own strings come from. The Host sends a
        // resolved copy with its status answer; this one covers the first
        // paint and the fallback.
        ctx.effect(() => ctx.locale.register(NAMESPACE, DICTIONARY), 'free-model-router: locale dictionary');
        // The page belongs on the plugin's own page in the Plugins panel: the
        // bundle's configuration seat, which the host renders between the
        // bundle's description and its rows.
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-free-model-router',
          inject: () => ({ t: key => ctx.locale.bind(NAMESPACE)(key) ?? key }),
        }, FreeRouterPage)), 'free-model-router: the bundle page');
      },
    };
  },
});
