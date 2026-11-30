window.__ModuleLoader__.load({ id: '@crocketc/dsh-capability-manager', factory(require) {
const React = require('react')

/** Browser entry for the Agent Capability Manager panel. */
const inject = ['slots']

const ID = 'dsh-capability-manager'
const ENDPOINT = '/api/dsh-capability-manager'
const categories = [
  ['skill-catalog', '全局技能', '#7843d6'],
  ['workspace-skill-catalog', '工作区技能', '#c23080'],
  ['builtin-tools', '内置工具', '#2761c5'],
  ['plugin-tools', '插件工具', '#ad6c0b'],
  ['mcp-tools', 'MCP 工具', '#008577'],
  ['unknown-tools', '未归因工具', '#767e91'],
  ['tool-prompt', '工具提示', '#755a35'],
  ['ptc-shared', 'PTC 共享声明', '#467da2'],
  ['run-code', 'PTC 固定入口', '#9663a0'],
  ['base-system', '基础系统提示词', '#62738c'],
  ['automatic', '其他自动注入', '#c76334'],
]

function budgetRows(budget) {
  const counts = new Map()
  for (const { key, tokens } of budget?.breakdown ?? []) {
    const category = /^ptc-.*-tools$/.test(key) ? key.slice(4) : key
    counts.set(category, (counts.get(category) ?? 0) + tokens)
  }
  return categories.map(([key, label, color], index) => ({
    key, label, color, tokens: counts.get(key) ?? 0, show: index < 5 || index >= 9 || counts.has(key),
  })).filter(row => row.show)
}

function apply(ctx) {
  const h = React.createElement
  const { useCallback, useEffect, useRef, useState } = React

  function request(action, payload = {}, signal) {
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-capability-manager': '1' },
      body: JSON.stringify({ action, ...payload }),
      signal,
    }).then(async response => {
      const value = await response.json().catch(() => ({}))
      if (!response.ok || value?.error) throw new Error(value?.error || `请求失败 (${response.status})`)
      return value
    })
  }

  function Panel({ useSessions }) {
    const [data, setData] = useState(null)
    const [draft, setDraft] = useState(null)
    const [savedPolicy, setSavedPolicy] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [toolQuery, setToolQuery] = useState('')
    const [skillQuery, setSkillQuery] = useState('')
    const [toolGroup, setToolGroup] = useState('builtin')
    const [toolStatus, setToolStatus] = useState('all')
    const [skillStatus, setSkillStatus] = useState('all')
    const [skillGroup, setSkillGroup] = useState('global')
    const [skillSource, setSkillSource] = useState('skills.sh')
    const [discoverQuery, setDiscoverQuery] = useState('')
    const [results, setResults] = useState([])
    const [target, setTarget] = useState('global')
    const [searching, setSearching] = useState(false)
    const seq = useRef(0)
    const debounce = useRef(null)
    const refreshTimer = useRef(null)
    const searchSeq = useRef(0)
    const sessions = useSessions(state => state)
    const activeSession = Object.values(sessions.byId).find(session => (session.retainedBy?.mainView ?? 0) > 0)?.id
    const [recordSession, setRecordSession] = useState(undefined)
    const [showActual, setShowActual] = useState(false)
    const sessionId = recordSession ?? activeSession

    const load = useCallback(async (selection = {}, quiet = false) => {
      const current = ++seq.current
      if (!quiet) { clearTimeout(refreshTimer.current); setBusy(true); setError('') }
      try {
        const next = await request('state', { sessionId, ...selection })
        if (current !== seq.current) return
        setData(next)
        if (!selection.draft) {
          setSavedPolicy(next.policy || { disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [] })
          setDraft(next.policy || { disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [] })
        }
      } catch (err) {
        if (current === seq.current) setError(err.message || String(err))
      } finally { if (current === seq.current && !quiet) setBusy(false) }
    }, [sessionId])

    useEffect(() => { load() }, [load])
    useEffect(() => () => { seq.current++; searchSeq.current++; clearTimeout(debounce.current); clearTimeout(refreshTimer.current) }, [])

    const refresh = useCallback((selection = {}, value = draft) => {
      clearTimeout(refreshTimer.current)
      refreshTimer.current = setTimeout(() => load({ ...selection, ...(value ? { draft: value } : {}) }, true), 180)
    }, [draft, load])

    const changed = JSON.stringify(draft) !== JSON.stringify(savedPolicy || {})
    const toggle = (kind, item) => {
      if (!item.available || item.fixed) return
      const isTool = kind === 'tool'
      const enabledKey = isTool ? 'enabledTools' : 'enabledSkills'
      const disabledKey = isTool ? 'disabledTools' : 'disabledSkills'
      const enabledNow = !!item.enabled
      const id = item.name
      const nextDraft = { ...(draft || {}), [enabledKey]: [...(draft?.[enabledKey] || [])], [disabledKey]: [...(draft?.[disabledKey] || [])] }
      nextDraft[enabledKey] = nextDraft[enabledKey].filter(value => value !== id)
      nextDraft[disabledKey] = nextDraft[disabledKey].filter(value => value !== id)
      if (enabledNow) nextDraft[disabledKey].push(id)
      else nextDraft[enabledKey].push(id)
      setDraft(() => {
        return nextDraft
      })
      const list = isTool ? 'tools' : 'skills'
      setData(previous => previous && ({ ...previous, [list]: previous[list].map(row => row.name === id ? { ...row, enabled: !enabledNow } : row) }))
      refresh({ presetId: data?.presetId, workspaceId: data?.workspaceId }, nextDraft)
    }

    async function save() {
      if (!draft || !data) return
      setBusy(true); setError(''); setNotice('')
      try {
        clearTimeout(refreshTimer.current)
        await request('save', { presetId: data.presetId, workspaceId: data.workspaceId, draft, sessionId })
        setNotice('配置已保存')
        await load({ presetId: data.presetId, workspaceId: data.workspaceId })
      } catch (err) { setError(err.message || String(err)) }
      finally { setBusy(false) }
    }

    const search = useCallback((query, source = skillSource) => {
      clearTimeout(debounce.current)
      if (!query.trim()) { setResults([]); setSearching(false); return }
      const requestId = ++searchSeq.current
      setSearching(true)
      debounce.current = setTimeout(async () => {
        try {
          const result = await request('search', { source, query: query.trim() })
          if (requestId === searchSeq.current) setResults(result.results || [])
        } catch (err) { if (requestId === searchSeq.current) setError(err.message || String(err)) }
        finally { if (requestId === searchSeq.current) setSearching(false) }
      }, 320)
    }, [skillSource])

    async function importSkill(selection) {
      setBusy(true); setError(''); setNotice('')
      try {
        const result = await request('import', { selection, workspaceId: data?.workspaceId, target })
        setNotice(`已导入 ${result.name || selection.name || selection.id || '技能'}`)
        await load({ presetId: data?.presetId, workspaceId: data?.workspaceId, ...(changed ? { draft } : {}) })
      } catch (err) { setError(err.message || String(err)) }
      finally { setBusy(false) }
    }

    if (!data) return h('div', { className: 'dcm' }, h(Style), h('header', { className: 'dcm-head' }, h('h1', null, 'Agent 能力管理')), error ? h('div', { className: 'dcm-error', role: 'alert' }, error) : h('p', { className: 'dcm-muted' }, '正在读取 DSH 能力目录…'))

    const matches = (row, query, state) => (state === 'all' || row.enabled === (state === 'enabled')) &&
      `${row.name} ${row.description || ''} ${row.source || ''}`.toLowerCase().includes(query.toLowerCase())
    const toolTab = (data.tools || []).filter(row => row.group === toolGroup)
    const skillTab = (data.skills || []).filter(row => row.group === skillGroup)
    const tools = toolTab.filter(row => matches(row, toolQuery, toolStatus))
    const skills = skillTab.filter(row => matches(row, skillQuery, skillStatus))
    const visibleBudget = showActual && data.actual ? data.actual.budget : data.budget
    const breakdown = budgetRows(visibleBudget)
    const n = value => Number(value || 0).toLocaleString('zh-CN')
    const labelGroup = value => ({ builtin: '内置工具', plugin: '插件工具', mcp: 'MCP 工具', unknown: '未归因', global: '全局技能', workspace: '工作区技能' })[value] || value || '其他'
    const delta = value => `${value > 0 ? '+' : ''}${n(value)}`
    const fee = value => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: data.pricing.currency, maximumFractionDigits: 4, signDisplay: 'exceptZero' }).format(value)
    const fees = data.pricing?.minimum == null ? data.pricing?.status || '暂无适用费率'
      : data.pricing.minimum === data.pricing.maximum ? fee(data.pricing.minimum) : `${fee(data.pricing.minimum)} ～ ${fee(data.pricing.maximum)}`
    const heading = h('header', { className: 'dcm-head' }, h('h1', null, 'Agent 能力管理'),
      h('div', { className: 'dcm-controls' },
        h('label', null, 'Agent 预设', h('select', { value: data.presetId || '', onChange: e => load({ presetId: e.target.value, workspaceId: data.workspaceId }) }, ...(data.presets || []).map(p => h('option', { key: p.id, value: p.id, disabled: p.available === false }, `${p.name}${p.available === false ? `（不可用：${p.reason || '无法加载'}）` : ''}`)))),
        h('label', null, '预算工作区', h('select', { value: data.workspaceId || '', onChange: e => load({
          presetId: data.presetId, workspaceId: e.target.value, ...(changed ? { draft } : {}),
        }) }, h('option', { value: '' }, '无工作区'), ...(data.workspaces || []).map(w => h('option', { key: w.id, value: w.id }, w.name)))),
        h('button', { className: 'dcm-primary', disabled: !changed || busy, onClick: save }, busy ? '处理中…' : '保存预设')))

    const displayedActual = showActual && data.actual
    const sessionOptions = sessions.ids.map(id => sessions.byId[id]).filter(row => row && !row.parentId)
    const summary = h('section', { className: 'dcm-summary' },
      h('article', { className: 'dcm-card' },
        h('div', { className: 'dcm-card-title' },
          title('整体统计', '月度费用按每月 1,500 次模型请求、未命中缓存的输入费率估算。'),
          h('span', null, `计价模型 ${data.pricing?.model || '—'} · DSH 默认`)),
        h('div', { className: 'dcm-metrics' },
          metric('已启用能力', `${n(data.budget?.count)} 项`, `${delta(data.budget.count - data.savedBudget.count)} 项较已保存`),
          metric('能力注入 · 单次', `${n(data.budget?.capability)} tok`, `${delta(data.budget.capability - data.savedBudget.capability)} tok 较已保存`),
          metric('初始注入 · 单次', `${n(data.budget?.total)} tok`, '含系统与其他自动注入'),
          metric('月度输入费用变化', fees, '每月 1,500 次模型请求'))),
      h('article', { className: 'dcm-card' },
        h('div', { className: 'dcm-card-title' },
          title(displayedActual ? '首请求注入明细 · 实际' : '首请求注入明细 · 估算', '按注入内容估算 token。技能按目录条目计量。预算排除用户消息、会话历史和工作区指令。'),
          sessionOptions.length > 0 && h('select', {
            'aria-label': '核对首请求的会话', value: sessionId || '',
            onChange: event => { setRecordSession(event.target.value); setShowActual(!!event.target.value) },
          }, h('option', { value: '' }, '选择会话核对'), ...sessionOptions.map(row => h('option', { key: row.id, value: row.id }, row.displayTitle))),
          data.actual && h('button', { className: 'dcm-button', onClick: () => setShowActual(!showActual) }, displayedActual ? '查看预算' : '查看实际')),
        h('div', { className: 'dcm-bar', 'aria-hidden': true }, ...breakdown.filter(row => row.tokens).map(row => h('i', {
          key: row.key, title: `${row.label} ${n(row.tokens)} tok`, style: { background: row.color, flexGrow: row.tokens },
        }))),
        h('div', { className: 'dcm-breakdown' },
          h('div', { className: 'dcm-breakcolumn' }, ...breakdown.filter(row => !['base-system', 'automatic'].includes(row.key)).map(budgetRow)),
          h('div', { className: 'dcm-breakcolumn' },
            budgetRow({ key: 'capability', label: 'Agent 能力小计', tokens: visibleBudget.capability }),
            ...breakdown.filter(row => ['base-system', 'automatic'].includes(row.key)).map(budgetRow),
            h('div', { className: 'dcm-breakrow dcm-total' }, h('strong', null, '初始注入总量'), h('strong', null, `${n(visibleBudget.total)} tok`)))),
        displayedActual && h('small', { className: 'dcm-caption' }, [
          data.actual.presetId && (data.presets.find(row => row.id === data.actual.presetId)?.name ?? data.actual.presetId),
          data.workspaces.find(row => row.id === data.actual.workspaceId)?.name,
          [data.actual.provider, data.actual.model].filter(Boolean).join(' / '),
          data.actual.inputTokens == null ? '' : `服务商报告输入 ${n(data.actual.inputTokens)} tok`,
        ].filter(Boolean).join(' · '))))

    const toolGroups = ['builtin', 'plugin', 'mcp', ...(data.tools.some(row => row.group === 'unknown') ? ['unknown'] : [])]
    const toolPanel = h('section', { className: 'dcm-card dcm-list' }, h('div', { className: 'dcm-listhead' }, h('h2', null, '工具'),
      tabs(toolGroups.map(group => [group, labelGroup(group)]), toolGroup, setToolGroup),
      h('span', null, `${toolTab.filter(x => x.enabled).length} / ${toolTab.length} 已启用`)),
      h('div', { className: 'dcm-filter' }, h('input', { type: 'search', value: toolQuery, placeholder: '搜索名称、说明或来源', onChange: e => setToolQuery(e.target.value), 'aria-label': '搜索工具' }), statusFilter(toolStatus, setToolStatus)),
      h('div', { className: 'dcm-scroll', role: 'region', 'aria-label': '工具列表' }, tools.length ? tools.map(row => itemRow(row, 'tool')) : empty('没有符合条件的工具')))

    const skillPanel = h('section', { className: 'dcm-card dcm-list' }, h('div', { className: 'dcm-listhead' }, h('h2', null, '技能'),
      tabs([['global', '全局技能'], ['workspace', '工作区技能'], ['discover', '发现技能']], skillGroup, setSkillGroup),
      skillGroup !== 'discover' && h('span', null, `${skillTab.filter(x => x.enabled).length} / ${skillTab.length} 已启用`)),
      skillGroup === 'discover' ? h('div', { className: 'dcm-discover' }, h('div', { className: 'dcm-filter' }, h('select', { value: skillSource, onChange: e => { setSkillSource(e.target.value); search(discoverQuery, e.target.value) } }, h('option', { value: 'skills.sh' }, 'skills.sh'), h('option', { value: 'github' }, 'GitHub 仓库')), h('input', { type: 'search', value: discoverQuery, placeholder: '搜索技能或公开仓库', onChange: e => { setDiscoverQuery(e.target.value); search(e.target.value) }, 'aria-label': '搜索发现技能' })), h('div', { className: 'dcm-target' }, h('span', null, '导入到'), h('select', { value: target, onChange: e => setTarget(e.target.value) }, h('option', { value: 'global' }, 'DSH 全局技能'), h('option', { value: 'workspace', disabled: !data.workspaceId }, '当前工作区技能'))), h('div', { className: 'dcm-scroll' }, searching ? empty('正在搜索…') : results.length ? results.map(row => h('div', { className: 'dcm-row', key: row.id }, h('div', { className: 'dcm-row-info' }, h('strong', null, row.name), h('small', null, row.description || ''), h('small', null, `${row.source || skillSource} · ${row.repository || ''}${row.path ? `/${row.path}` : ''}`)), h('button', { className: 'dcm-button', disabled: busy, onClick: () => importSkill(row) }, '导入'))) : empty('输入关键词搜索技能目录')))
        : h(React.Fragment, null, h('div', { className: 'dcm-filter' }, h('input', { type: 'search', value: skillQuery, placeholder: '搜索名称、说明或来源', onChange: e => setSkillQuery(e.target.value), 'aria-label': '搜索技能' }), statusFilter(skillStatus, setSkillStatus)), h('div', { className: 'dcm-scroll', role: 'region', 'aria-label': '技能列表' }, skills.length ? skills.map(row => itemRow(row, 'skill')) : empty('没有符合条件的技能'))))

    return h('main', { className: 'dcm' }, h(Style), heading, error ? h('div', { className: 'dcm-error', role: 'alert' }, error) : null, notice ? h('div', { className: 'dcm-notice', role: 'status' }, notice) : null,
      h('div', { className: 'dcm-dashboard' }, summary, toolPanel, skillPanel))

    function metric(label, value, detail) {
      return h('div', { className: 'dcm-metric', key: label }, h('small', null, label), h('strong', null, value), h('small', null, detail))
    }
    function title(label, help) {
      return h('h2', null, label, h('button', { type: 'button', className: 'dcm-help', title: help, 'aria-label': help }, '!'))
    }
    function budgetRow(row) {
      return h('div', { className: 'dcm-breakrow', key: row.key },
        h('span', null, row.color && h('i', { style: { background: row.color } }), row.label),
        h('strong', null, `${n(row.tokens)} tok`))
    }
    function tabs(options, selected, setSelected) {
      return h('div', { className: 'dcm-tabs' }, ...options.map(([key, label]) => h('button', {
        key, className: selected === key ? 'active' : '', 'aria-pressed': selected === key, onClick: () => setSelected(key),
      }, label)))
    }
    function statusFilter(selected, setSelected) {
      return h('select', { value: selected, onChange: event => setSelected(event.target.value), 'aria-label': '按状态筛选' },
        ...[['all', '全部状态'], ['enabled', '已启用'], ['disabled', '已关闭']].map(([key, label]) => h('option', { key, value: key }, label)))
    }
    function empty(text) { return h('p', { className: 'dcm-empty', role: 'status' }, text) }
    function itemRow(row, kind) {
      return h('div', { className: 'dcm-row', key: `${kind}:${row.name}` }, h('div', { className: 'dcm-row-info' }, h('strong', { title: row.name }, row.name), h('small', { title: row.description || '' }, row.description || '无说明'), h('small', null, `${labelGroup(row.group)} · ${row.source || '来源未说明'}`)), h('span', { className: 'dcm-tokens' }, `≈${n(row.tokens)} tok`), row.fixed ? h('span', { className: 'dcm-fixed' }, '始终启用') : h('button', { type: 'button', role: 'switch', className: `dcm-switch ${row.enabled ? 'on' : ''}`, 'aria-checked': !!row.enabled, 'aria-label': `${row.enabled ? '关闭' : '启用'} ${row.name}`, disabled: row.available === false || busy, title: row.reason, onClick: () => toggle(kind, row) }, h('span')))
    }
  }

  function Style() {
    return h('style', null, `.dcm{--ink:#17243a;--muted:#68768a;--line:#dce3ed;--accent:#2867c8;color:var(--ink);font:14px/1.45 Inter,"Segoe UI",sans-serif;padding:22px 26px 32px;min-height:100%;box-sizing:border-box;background:#f3f6fa}
.dcm *{box-sizing:border-box}
.dcm-head{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;margin-bottom:14px}
.dcm h1{font-size:26px;margin:0 0 3px}
.dcm h2{font-size:16px;margin:0}
.dcm-muted,.dcm-caption{color:var(--muted);font-size:12px;margin:3px 0 0}
.dcm-controls{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.dcm-controls label{display:grid;gap:4px;font-size:11px;color:var(--muted)}
.dcm select,.dcm input{min-width:140px;border:1px solid #bbc9da;border-radius:7px;padding:7px 9px;background:white;color:var(--ink);font:inherit}
.dcm button{font:inherit;cursor:pointer}
.dcm-primary,.dcm-button{border:1px solid #c7d2e1;border-radius:7px;padding:7px 12px;background:#fff;color:#24344b}
.dcm-primary{background:#2867c8;border-color:#2867c8;color:white;font-weight:600}
.dcm button:disabled{opacity:.48;cursor:not-allowed}
.dcm-dashboard{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:minmax(245px,34vh) minmax(330px,1fr);gap:12px;min-height:620px}
.dcm-summary{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:minmax(0,1fr) auto;gap:10px;min-height:0}
.dcm-card{background:#fff;border:1px solid var(--line);border-radius:11px;box-shadow:0 2px 8px #24395408;min-width:0}
.dcm-summary>.dcm-card{padding:12px 15px;overflow:auto}
.dcm-card-title,.dcm-listhead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dcm-card-title>span,.dcm-listhead>span{font-size:11px;color:var(--muted)}
.dcm-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:12px 0 7px}
.dcm-metric{padding:10px 8px;border:1px solid var(--line);border-radius:8px;background:#f8fafc;min-width:0}
.dcm-metric small{display:block;color:var(--muted);font-size:11px}
.dcm-metric strong{display:block;font-size:clamp(15px,1.7vw,22px);margin-top:3px;overflow-wrap:anywhere}
.dcm-breakdown{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 14px;margin:10px 0}
.dcm-breakrow{display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid #edf0f5;padding:3px 0;font-size:12px}
.dcm-breakrow strong{white-space:nowrap}
.dcm-actual{grid-column:1/-1;display:flex;gap:15px;flex-wrap:wrap;padding:7px 12px;border:1px solid #cddbeb;border-radius:8px;background:#f8fbff;font-size:12px}
.dcm-list{display:flex;flex-direction:column;min-height:0;overflow:hidden}
.dcm-listhead{padding:10px 13px;border-bottom:1px solid var(--line)}
.dcm-filter{display:flex;gap:7px;padding:8px 12px;border-bottom:1px solid var(--line)}
.dcm-filter input{flex:1;min-width:0;padding:6px 8px;font-size:12px}
.dcm-filter select{min-width:95px;padding:6px;font-size:12px}
.dcm-scroll{flex:1;min-height:0;overflow:auto;padding:4px 12px 10px;overscroll-behavior:contain}
.dcm-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:10px;padding:8px 2px;border-bottom:1px solid #edf0f5}
.dcm-row-info{min-width:0;display:flex;flex-direction:column}
.dcm-row-info strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.dcm-row-info small{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}
.dcm-tokens,.dcm-fixed{font-size:11px;color:var(--muted);white-space:nowrap}
.dcm-switch{width:38px;height:22px;border:0;border-radius:12px;padding:2px;background:#cbd3df;transition:background .15s}
.dcm-switch span{display:block;width:18px;height:18px;border-radius:50%;background:white;box-shadow:0 1px 3px #0003;transition:transform .15s}
.dcm-switch.on{background:#2867c8}
.dcm-switch.on span{transform:translateX(16px)}
.dcm-tabs{display:flex;gap:14px;padding:5px 12px;border-bottom:1px solid var(--line);overflow:auto;flex:none}
.dcm-tabs button{border:0;border-bottom:2px solid transparent;background:none;color:var(--muted);padding:5px 1px;white-space:nowrap;font-size:12px}
.dcm-tabs button.active{color:var(--accent);border-color:var(--accent);font-weight:600}
.dcm-discover{display:flex;flex:1;min-height:0;flex-direction:column}
.dcm-target{display:flex;align-items:center;gap:8px;padding:5px 12px;color:var(--muted);font-size:12px}
.dcm-target select{padding:4px;min-width:0}
.dcm-empty{padding:16px 4px;color:var(--muted);font-size:12px}
.dcm-error,.dcm-notice{padding:8px 11px;margin:0 0 10px;border-radius:7px;font-size:12px}
.dcm-error{color:#9c2f26;background:#fff0ee;border:1px solid #f0c4bf}
.dcm-notice{color:#24623c;background:#effaf2;border:1px solid #c7e7ce}
@media(max-width:850px){.dcm{padding:16px}
.dcm-head{align-items:flex-start;flex-direction:column}
.dcm-dashboard{display:flex;flex-direction:column;min-height:0}
.dcm-summary{grid-template-columns:1fr;grid-template-rows:auto}
.dcm-summary>.dcm-card{min-height:190px}
.dcm-list{min-height:270px}
.dcm-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}
.dcm{height:100%;min-height:0;padding:14px 16px;display:flex;flex-direction:column;overflow:auto;container-type:inline-size}
.dcm-head{align-items:center;margin-bottom:9px;gap:8px}
.dcm h1{font-size:20px;margin:0;white-space:nowrap}
.dcm-dashboard{flex:1;min-height:0;grid-template-rows:auto minmax(170px,1fr);gap:8px}
.dcm-summary{grid-template-rows:auto;gap:8px}
.dcm-summary>.dcm-card{padding:9px 11px;overflow:visible;min-height:0}
.dcm-card-title{min-height:24px;justify-content:flex-start;flex-wrap:wrap;gap:5px}
.dcm-card-title h2{margin-right:auto}
.dcm-card-title select,.dcm-card-title .dcm-button{font-size:11px;padding:2px 5px;min-width:0;max-width:110px}
.dcm-help{margin-left:5px;border:0;border-radius:50%;height:15px;width:15px;padding:0;background:#e7edf4;color:#58697e;font-size:10px!important}
.dcm-metrics{grid-template-columns:repeat(2,minmax(0,1fr));margin:5px 0 0;gap:5px}
.dcm-metric{min-width:0;padding:4px 7px;background:#fcfdff}
.dcm-metric strong{font-size:17px;line-height:1.16;margin:1px 0}
.dcm-bar{display:flex;height:7px;border-radius:7px;overflow:hidden;background:#e9eef5;margin:5px 0}
.dcm-bar i{flex-basis:0}
.dcm-breakdown{margin:0;gap:9px}
.dcm-breakcolumn{display:grid;grid-auto-rows:minmax(18px,auto);align-content:start}
.dcm-breakrow{border:0;align-items:center;padding:0;gap:4px}
.dcm-breakrow span{display:flex;gap:4px;align-items:center}
.dcm-breakrow i{display:block;flex:none;width:7px;height:7px;border-radius:2px}
.dcm-total{grid-row:span 2;border-top:1px solid var(--line);margin-top:2px}
.dcm-listhead{padding:0 8px;justify-content:flex-start;gap:7px;flex-wrap:wrap}
.dcm-listhead>span{margin-left:auto;white-space:nowrap}
.dcm-listhead .dcm-tabs{padding:0;gap:8px;border:0}
.dcm-filter{padding:4px 8px}
.dcm-row{padding:5px 2px}
@media(max-height:580px){.dcm-dashboard{flex:none;min-height:470px}}
@container (max-width:640px){.dcm-dashboard{display:flex;flex-direction:column}.dcm-summary{grid-template-columns:1fr}.dcm-list{height:45vh;min-height:270px;flex:none}}
`)
  }

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ID }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: ID, label: 'Agent能力管理' }, function Icon() { return h('span', { 'aria-hidden': true, className: 'dcm-sidebar-icon' }, '◈') }))
}

return { inject, apply }
} })
