window.__ModuleLoader__.load({ id: '@crocketc/dsh-capability-manager', factory(require) {
const React = require('react')

/** Browser entry for the Agent Capability Manager panel. */
const inject = ['slots', 'pluginNavigation', 'remote', 'remote.session']

const ID = 'dsh-capability-manager'
const PACKAGE_NAME = '@crocketc/dsh-capability-manager'
const ENDPOINT = '/api/dsh-capability-manager'
const MARKET_CAPABILITIES_PATH = '/dsh-market/api/v1/capabilities'
const MARKET_UPDATES_PATH = '/dsh-market/api/v1/updates'
const MARKET_OPERATIONS_PATH = '/dsh-market/api/v1/operations'
const PLUGIN_VERSION = '0.5.0'
const WORKSPACE_VIEW_PERSIST_KEY = 'dsh.workspace.view.v5'
const ARCHIVED_FILTERS = new Set(['default', 'show', 'only'])
const categories = [
  ['skill-catalog', '全局技能', '#7843d6'],
  ['workspace-skill-catalog', '工作区技能', '#c23080'],
  ['builtin-tools', '内置工具', '#2761c5'],
  ['plugin-tools', '插件工具', '#ad6c0b'],
  ['mcp-tools', 'MCP 工具', '#008577'],
  ['unknown-tools', '其他来源工具', '#767e91'],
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

const sessionPicker = {
  workspaceViewStore(slots) {
    const entry = slots?.entries('sidebar.workspaces').find(candidate => candidate.store?.spec?.persist === WORKSPACE_VIEW_PERSIST_KEY)
    try {
      const store = entry?.store?.create?.()
      return store && typeof store.getSnapshot === 'function' && typeof store.subscribe === 'function' ? store : undefined
    } catch {
      return undefined
    }
  },

  readArchivedFilter(slots) {
    const filter = this.workspaceViewStore(slots)?.getSnapshot()?.archivedFilter
    return ARCHIVED_FILTERS.has(filter) ? filter : 'default'
  },

  subscribeArchivedFilter(slots, listener) {
    let store
    let unsubscribeStore = () => {}
    const attach = () => {
      const nextStore = this.workspaceViewStore(slots)
      if (nextStore === store) return
      unsubscribeStore()
      store = nextStore
      unsubscribeStore = store?.subscribe(listener) ?? (() => {})
      listener()
    }
    const unsubscribeSlots = slots.subscribe('sidebar.workspaces', () => {
      attach()
    })
    attach()
    return () => {
      unsubscribeStore()
      unsubscribeSlots()
    }
  },

  currentSidebarSessionId(sessions) {
    let session = Object.values(sessions?.byId ?? {}).find(row => (row.retainedBy?.mainView ?? 0) > 0)
    const seen = new Set()
    while ((session?.origin === 'subagent' || session?.origin === 'side') && session.parentId !== undefined && !seen.has(session.id)) {
      seen.add(session.id)
      const parent = sessions.byId[session.parentId]
      if (!parent) break
      session = parent
    }
    return session?.id
  },

  options(sessions, archivedSessionIds, archivedFilter, t, workspaces = [], workspaceId = '') {
    const archived = new Set(archivedSessionIds ?? [])
    const workspaceSessions = new Set(workspaces
      .filter(row => !workspaceId || row.workspaceId === workspaceId)
      .flatMap(row => row.sessionIds))
    const current = this.currentSidebarSessionId(sessions)
    return (sessions?.ids ?? []).flatMap(id => {
      const row = sessions.byId?.[id]
      if (!row || row.origin === 'subagent' || row.origin === 'side' || (row.blank && row.id !== current)) return []
      if (workspaceSessions.has(id) !== !!workspaceId) return []
      const isArchived = archived.has(row.id)
      if (archivedFilter === 'only' ? !isArchived : archivedFilter !== 'show' && isArchived) return []
      return [{ id: row.id, label: row.blank ? t('session.new') : row.title || t('session.untitled') }]
    })
  },

  selectedSessionId(explicitSessionId, currentSessionId, visibleOptions) {
    const candidate = explicitSessionId === undefined ? currentSessionId : explicitSessionId
    return visibleOptions.some(row => row.id === candidate) ? candidate : undefined
  },

  selectionReducer(state, action) {
    switch (action.type) {
      case 'select':
        return { ...state, sessionId: action.sessionId || null }
      case 'toggle-view':
        return { ...state, showActual: !state.showActual }
      default:
        return state
    }
  },
}

function apply(ctx) {
  const h = React.createElement
  const { useCallback, useEffect, useReducer, useRef, useState } = React

  const labels = { included: '进入首请求', demand: '按需加载', excluded: '不进首请求', conditional: '待确定' }
  function statusOf(row) {
    if (row.conditional) return 'conditional'
    if (row.enabled) return 'included'
    return row.onDemand ? 'demand' : 'excluded'
  }

  function Hint({ text, className, children }) {
    const [position, setPosition] = useState(null)
    function show(event) {
      const rect = event.currentTarget.getBoundingClientRect()
      const top = rect.bottom < window.innerHeight - 180
      setPosition({
        left: Math.max(6, Math.min(rect.right - 245, window.innerWidth - 255)),
        ...(top ? { top: rect.bottom + 5 } : { bottom: window.innerHeight - rect.top + 5 }),
      })
    }
    const hide = () => setPosition(null)
    return h('span', { className: 'dcm-hint ' + className, tabIndex: 0, 'aria-label': text,
      onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide,
      onKeyDown: event => { if (event.key === 'Escape') hide() } },
      children, position && h('span', { className: 'dcm-pop', role: 'tooltip', style: position }, text))
  }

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

  async function marketApi(signal) {
    try {
      const capabilityResponse = await fetch(MARKET_CAPABILITIES_PATH, { credentials: 'same-origin', signal })
      if (!capabilityResponse.ok) return undefined
      const capability = await capabilityResponse.json()
      if (capability.schema !== 'dsh-market/update-api/v1' || capability.apiVersion !== 1 ||
        capability.stability === undefined || !capability.features?.check || !capability.features?.update || !capability.features?.progress ||
        capability.endpoints?.updates !== MARKET_UPDATES_PATH || capability.endpoints?.operations !== MARKET_OPERATIONS_PATH) return undefined
      return true
    } catch {
      return undefined
    }
  }

  async function checkMarketUpdate(installedSource, installedVersion, signal) {
    try {
      if (!['npm', 'git'].includes(installedSource)) return undefined
      if (!await marketApi(signal)) return undefined
      const response = await fetch(`${MARKET_UPDATES_PATH}?name=${encodeURIComponent(PACKAGE_NAME)}&force=1`, { credentials: 'same-origin', signal })
      if (!response.ok) return undefined
      const result = await response.json()
      if (result.schema !== 'dsh-market/update-api/v1' || result.package?.name !== PACKAGE_NAME) return undefined
      const item = result.package
      const reportedSource = typeof item.source === 'string' ? item.source : item.source?.kind
      const marketSource = ({ github: 'git', git: 'git', npm: 'npm', registry: 'npm' })[String(reportedSource || '').toLowerCase()]
      if (!marketSource || marketSource !== installedSource || item.installedVersion !== installedVersion ||
        (item.updateAvailable && typeof item.latestVersion !== 'string')) return undefined
      return { version: item.installedVersion, ...(item.updateAvailable ? { update: item.latestVersion } : {}),
        status: 'checked', source: marketSource, market: true }
    } catch {
      return undefined
    }
  }

  function Panel({ useSessions, useWorkspaces, t }) {
    const [data, setData] = useState(null)
    const [selection, setSelection] = useState({})
    const [budgetStatus, setBudgetStatus] = useState('loading')
    const [record, setRecord] = useState(null)
    const [recordRevision, setRecordRevision] = useState(0)
    const [pluginVersion, setPluginVersion] = useState({ version: PLUGIN_VERSION })
    const [draft, setDraft] = useState(null)
    const [savedPolicy, setSavedPolicy] = useState(null)
    const [busy, setBusy] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [refreshStatus, setRefreshStatus] = useState('')
    const [updateProgress, setUpdateProgress] = useState('')
    const [updateFallback, setUpdateFallback] = useState(false)
    const [updatingPlugin, setUpdatingPlugin] = useState(false)
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [toolQuery, setToolQuery] = useState('')
    const [skillQuery, setSkillQuery] = useState('')
    const [toolGroup, setToolGroup] = useState(null)
    const [toolStatus, setToolStatus] = useState('all')
    const [skillStatus, setSkillStatus] = useState('all')
    const [skillGroup, setSkillGroup] = useState('global')
    const [skillSource, setSkillSource] = useState('skills.sh')
    const [discoverQuery, setDiscoverQuery] = useState('')
    const [discoveryError, setDiscoveryError] = useState('')
    const [results, setResults] = useState([])
    const [feedback, setFeedback] = useState(null)
    const [folderMessage, setFolderMessage] = useState('')
    const [target, setTarget] = useState('global')
    const [searching, setSearching] = useState(false)
    const seq = useRef(0)
    const background = useRef(null)
    const warmed = useRef(new Map())
    const debounce = useRef(null)
    const feedbackTimer = useRef(null)
    const refreshGeneration = useRef(0)
    const searchSeq = useRef(0)
    const importContext = useRef(0)
    const updateInFlight = useRef(false)
    const updateController = useRef(null)
    const sessions = useSessions(state => state)
    const { items: workspaces, archivedSessionIds } = useWorkspaces(state => state)
    const [archivedFilter, setArchivedFilter] = useState(() => sessionPicker.readArchivedFilter(ctx.slots))
    const [recordSelection, dispatchRecordSelection] = useReducer(sessionPicker.selectionReducer, { sessionId: undefined, showActual: false })
    const workspaceId = selection.workspaceId ?? data?.workspaceId ?? ''
    const presetId = selection.presetId ?? data?.presetId ?? ''
    const sessionOptions = sessionPicker.options(sessions, archivedSessionIds, archivedFilter, t, workspaces, workspaceId)
    const activeSession = sessionPicker.currentSidebarSessionId(sessions)
    const sessionId = sessionPicker.selectedSessionId(recordSelection.sessionId, activeSession, sessionOptions)
    const showActual = recordSelection.showActual
    const currentRecord = record?.sessionId === sessionId && record?.workspaceId === workspaceId
      && record?.revision === recordRevision ? record : null

    useEffect(() => {
      return sessionPicker.subscribeArchivedFilter(ctx.slots, () => {
        setArchivedFilter(sessionPicker.readArchivedFilter(ctx.slots))
      })
    }, [])

    const load = useCallback(async (inputs = {}, warm = false) => {
      const current = ++seq.current
      const key = (preset, workspace) => JSON.stringify([preset, workspace])
      const scope = key(inputs.presetId, inputs.workspaceId ?? '')
      if (inputs.refresh) {
        warmed.current.clear()
        if (background.current) background.current.reusable = false
      }
      setBudgetStatus('loading')
      setError('')
      try {
        let next
        const compatible = !inputs.refresh && !inputs.draft
        const running = compatible && background.current?.reusable && background.current.scope === scope
          ? background.current : null
        const prepared = compatible && warmed.current.get(scope)
        warmed.current.delete(scope)
        if (prepared) {
          const revision = await request('catalog-revision').catch(() => ({}))
          if (prepared.toolRegistryRevision === revision.revision) next = prepared
        }
        if (!next && warm && compatible) {
          const { snapshot } = await request('snapshot', inputs).catch(() => ({}))
          if (current !== seq.current) return undefined
          if (snapshot) setData(snapshot)
        }
        if (current !== seq.current) return undefined
        next ??= await (running?.promise ?? request('state', inputs))
        if (current !== seq.current) return undefined
        setData(previous => !next.budget && previous?.budget && previous.presetId === next.presetId &&
          previous.workspaceId === next.workspaceId ? previous : next)
        setBudgetStatus(next.budget ? 'ready' : 'unavailable')
        if (!inputs.draft && next.budget) {
          setSavedPolicy(next.policy || { disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [] })
          setDraft(next.policy || { disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [] })
        }
        if (warm && next.budget) {
          // Give the foreground render a frame before starting another preset.
          requestAnimationFrame(() => requestAnimationFrame(async () => {
            await background.current?.promise.catch(() => {})
            for (const preset of next.presets) {
              if (current !== seq.current) break
              if (!preset.available || preset.id === next.presetId) continue
              const candidate = key(preset.id, next.workspaceId)
              const previous = warmed.current.get(candidate)
              if (previous?.toolRegistryRevision === next.toolRegistryRevision) continue
              const promise = request('state', { presetId: preset.id, workspaceId: next.workspaceId })
              const job = { scope: candidate, promise, reusable: true }
              background.current = job
              try {
                const result = await promise
                if (result.budget && current === seq.current) warmed.current.set(candidate, result)
              } catch {
                // A failed prewarm leaves the last successful snapshot on disk.
              } finally {
                if (background.current === job) background.current = null
              }
            }
          }))
        }
        return !!next.budget
      } catch (err) {
        if (current === seq.current) {
          setError(err.message || String(err))
          setBudgetStatus('unavailable')
        }
        return current === seq.current ? false : undefined
      }
    }, [])

    useEffect(() => { load({}, true) }, [load])
    useEffect(() => {
      if (recordSelection.sessionId && !sessionId) dispatchRecordSelection({ type: 'select' })
    }, [recordSelection.sessionId, sessionId])
    useEffect(() => {
      setRecord(null)
      if (!sessionId) return
      const controller = new AbortController()
      request('actual', { sessionId, workspaceId }, controller.signal).then(({ actual }) => {
        if (!controller.signal.aborted) setRecord({ sessionId, workspaceId, revision: recordRevision, actual })
      }).catch(() => {
        if (!controller.signal.aborted) setRecord({ sessionId, workspaceId, revision: recordRevision, failed: true })
      })
      return () => controller.abort()
    }, [sessionId, workspaceId, recordRevision])
    useEffect(() => {
      if (!data || typeof data.toolRegistryRevision !== 'number') return
      let active = true
      let checking = false
      const checkRegistry = async () => {
        if (checking || busy || refreshing || background.current || budgetStatus !== 'ready') return
        checking = true
        const current = seq.current
        try {
          const latest = await request('catalog-revision')
          if (!active || current !== seq.current || latest.revision === data.toolRegistryRevision) return
          await load({ presetId, workspaceId, ...(presetId === data.presetId && draft &&
            JSON.stringify(draft) !== JSON.stringify(savedPolicy) ? { draft } : {}) })
        } catch {
          // Keep the last usable catalog when the lightweight revision check is unavailable.
        } finally {
          checking = false
        }
      }
      const interval = setInterval(checkRegistry, 3000)
      return () => { active = false; clearInterval(interval) }
    }, [data?.toolRegistryRevision, data?.presetId, presetId, workspaceId, draft, savedPolicy, busy, refreshing, budgetStatus, load])
    useEffect(() => {
      let active = true
      request('plugin-version').then(local => checkMarketUpdate(local.source, local.version).then(result => result || local))
        .then(result => { if (active && result.status !== 'unavailable') setPluginVersion(result) }).catch(() => {})
      return () => { active = false }
    }, [])
    useEffect(() => () => {
      seq.current++; searchSeq.current++; refreshGeneration.current++
      updateController.current?.abort()
      clearTimeout(debounce.current); clearTimeout(feedbackTimer.current)
    }, [])

    async function refreshInventory() {
      if (!data || refreshing || busy) return
      clearTimeout(feedbackTimer.current)
      const generation = ++refreshGeneration.current
      setRefreshing(true)
      setRefreshStatus('正在刷新能力清单…')
      setError('')
      setRecordRevision(value => value + 1)
      const succeeded = await load({ presetId, workspaceId, refresh: true,
        ...(presetId === data.presetId && draft && JSON.stringify(draft) !== JSON.stringify(savedPolicy) ? { draft } : {}) })
      let versionCheck = '插件版本检查暂不可用'
      try {
        const localVersion = await request('plugin-version')
        const nextVersion = await checkMarketUpdate(localVersion.source, localVersion.version) || localVersion
        if (generation === refreshGeneration.current && nextVersion.status !== 'unavailable') setPluginVersion(nextVersion)
        versionCheck = nextVersion.status === 'checked'
          ? '插件版本检查完成'
          : nextVersion.status === 'unsupported'
            ? '插件来源暂不支持版本检查'
            : nextVersion.status === 'unavailable'
              ? '插件版本检查暂不可用'
              : '插件版本状态已刷新'
      } catch {
        // Keep the last successful version result if local source checking also fails.
      }
      if (generation !== refreshGeneration.current) return
      setRefreshing(false)
      const inventoryCheck = succeeded === true ? '能力清单已刷新' : succeeded === false ? '能力清单刷新失败' : '能力清单刷新状态已变化'
      setRefreshStatus(`${inventoryCheck}；${versionCheck}`)
      feedbackTimer.current = setTimeout(() => setRefreshStatus(''), 1800)
    }

    async function updatePlugin() {
      if (!pluginVersion.market) { ctx.pluginNavigation.openBundle(PACKAGE_NAME); return }
      if (updateInFlight.current) return
      updateInFlight.current = true
      const controller = new AbortController()
      updateController.current = controller
      setUpdatingPlugin(true)
      setUpdateFallback(false)
      setUpdateProgress('正在通过插件市场更新…')
      try {
        const localVersion = await request('plugin-version', {}, controller.signal)
        const verifiedMarketVersion = await checkMarketUpdate(localVersion.source, localVersion.version, controller.signal)
        if (controller.signal.aborted) return
        if (!verifiedMarketVersion?.market || verifiedMarketVersion.source !== localVersion.source) {
          ctx.pluginNavigation.openBundle(PACKAGE_NAME); setUpdateProgress('插件市场来源校验未通过，已打开 DSH 插件管理器'); return
        }
        if (!verifiedMarketVersion.update) {
          setPluginVersion(verifiedMarketVersion)
          setUpdateProgress('插件已是最新版本')
          return
        }
        const response = await fetch(MARKET_UPDATES_PATH, { method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ packageName: PACKAGE_NAME }), signal: controller.signal })
        if (!response.ok) throw new Error(`更新请求失败 (${response.status})`)
        const { operationId } = await response.json()
        if (!operationId) throw new Error('更新接口未返回操作编号')
        for (let attempt = 0; attempt < 300; attempt++) {
          const progress = await fetch(`${MARKET_OPERATIONS_PATH}?operationId=${encodeURIComponent(operationId)}`, { credentials: 'same-origin', signal: controller.signal })
          if (!progress.ok) throw new Error(`读取更新进度失败 (${progress.status})`)
          const operation = await progress.json()
          const state = operation.operation || operation
          setUpdateProgress(state.message || state.step || state.status || '正在更新…')
          if (['succeeded', 'failed', 'cancelled', 'rolled-back'].includes(state.status)) {
            if (state.status === 'rolled-back') {
              setUpdateProgress(state.message || '更新失败，已回滚到更新前版本')
              setUpdateFallback(true)
              return
            }
            if (state.status === 'failed' || state.status === 'cancelled') throw new Error(state.message || '更新未完成')
            if (state.installedVersion) setPluginVersion({ version: state.installedVersion, status: 'checked', source: pluginVersion.source })
            setUpdateProgress(state.restartRequired ? '更新完成，请重启 DSH' : '更新完成')
            return
          }
          await new Promise(resolve => setTimeout(resolve, 1000))
        }
        throw new Error('等待更新结果超时，请在插件市场已安装页面查看状态')
      } catch (error) {
        if (controller.signal.aborted) return
        setUpdateProgress(error.message || '市场更新不可用，请在 DSH 插件管理器中更新')
        setUpdateFallback(true)
      } finally {
        updateInFlight.current = false
        if (updateController.current === controller) updateController.current = null
        if (!controller.signal.aborted) setUpdatingPlugin(false)
      }
    }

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
      load({ presetId, workspaceId, draft: nextDraft })
    }

    async function save() {
      if (!draft || !data) return
      setBusy(true); setError(''); setNotice('')
      try {
        await request('save', { presetId, workspaceId, draft })
        setNotice('配置已保存')
        await load({ presetId, workspaceId })
      } catch (err) { setError(err.message || String(err)) }
      finally { setBusy(false) }
    }

    useEffect(() => {
      importContext.current++
      setFeedback(null)
      setFolderMessage('')
    }, [workspaceId, presetId, skillGroup, target, skillSource, discoverQuery])

    useEffect(() => {
      if (!feedback?.pending) return
      if (data?.skills?.some(row => row.name === feedback.name && row.group === feedback.group)) {
        const place = feedback.group === 'workspace' ? '当前工作区技能' : '全局技能'
        setFeedback({ message: `已导入 ${feedback.name} 到${place}` })
        return
      }
      const timer = setTimeout(() => {
        setFeedback({ warning: true, message: '技能文件已写入，DSH 暂未识别，请刷新重试' })
      }, Math.max(0, feedback.deadline - Date.now()))
      return () => clearTimeout(timer)
    }, [feedback, data])

    useEffect(() => {
      if (!feedback?.pending || busy || budgetStatus !== 'ready') return
      const timer = setTimeout(() => load({ presetId, workspaceId, refresh: true,
        ...(changed ? { draft } : {}) }), 1300)
      return () => clearTimeout(timer)
    }, [feedback, busy, budgetStatus, load, presetId, workspaceId, changed, draft])

    const [openingFolder, setOpeningFolder] = useState(null)
    async function openFolder(row) {
      if (openingFolder) return
      const { directory, name, group } = row
      setOpeningFolder(directory)
      try {
        await activateFolder({ directory, name, group })
      } finally {
        setOpeningFolder(null)
      }
    }

    async function activateFolder({ directory, name, group }) {
      setFolderMessage('')
      try {
        if (data.windowsFolders) {
          const shown = await request('show-folder', { directory, name, group, presetId, workspaceId })
          if (shown.focused) return
          if (!shown.fallback) {
            setFolderMessage('已请求打开目录，请在任务栏查看资源管理器')
            return
          }
        }
        const result = await ctx.remote.session.openWorkspacePath({ path: directory })
        if (result?.ok || result?.opened) return
      } catch { /* Web hosts may lack the desktop bridge. */ }
      try {
        await navigator.clipboard.writeText(directory)
        setFolderMessage('无法直接打开，已复制路径 ' + directory)
      } catch {
        setFolderMessage('请手动复制路径 ' + directory)
      }
    }

    const search = useCallback((query, source = skillSource) => {
      clearTimeout(debounce.current)
      setDiscoveryError('')
      const requestId = ++searchSeq.current
      if (!query.trim()) { setResults([]); setSearching(false); return }
      setSearching(true)
      debounce.current = setTimeout(async () => {
        try {
          const result = await request('search', { source, query: query.trim() })
          if (requestId === searchSeq.current) setResults(result.results || [])
        } catch (err) { if (requestId === searchSeq.current) setDiscoveryError(err.message || String(err)) }
        finally { if (requestId === searchSeq.current) setSearching(false) }
      }, 320)
    }, [skillSource])

    async function importSkill(selection) {
      const generation = importContext.current
      setBusy(true); setError(''); setDiscoveryError(''); setFeedback(null)
      try {
        const result = await request('import', { selection, workspaceId: data?.workspaceId, target })
        if (generation !== importContext.current) return
        setFeedback({ name: result.name, group: target, pending: true,
          deadline: Date.now() + 10000, message: '正在更新技能列表…' })
        await load({ presetId: data?.presetId, workspaceId: data?.workspaceId, ...(changed ? { draft } : {}) })
      } catch (err) {
        if (generation === importContext.current) setDiscoveryError(err.message || String(err))
      }
      finally { setBusy(false) }
    }

    if (!data) return h('div', { className: 'dcm' }, h(Style), h('header', { className: 'dcm-head' }, h('h1', null, 'Agent 能力管理')), error ? h('div', { className: 'dcm-error', role: 'alert' }, error) : h('p', { className: 'dcm-muted' }, '正在读取 DSH 能力目录…'))

    const matches = (row, query, state) => (state === 'all' || row.enabled === (state === 'enabled')) &&
      `${row.name} ${row.description || ''} ${row.provider || row.source || ''}`.toLowerCase().includes(query.toLowerCase())
    const activeToolGroup = toolGroup ?? (data.tools.some(row => row.group === 'builtin' && !row.fixed) ? 'builtin'
      : ['unknown', 'plugin', 'mcp'].find(group => data.tools.some(row => row.group === group)) ?? 'builtin')
    const toolTab = data.tools.filter(row => row.group === activeToolGroup)
    const supportsSkills = data.supportsSkills === true
    const activeSkillGroup = !supportsSkills && skillGroup === 'discover' ? 'global' : skillGroup
    const skillTab = (data.skills || []).filter(row => row.group === activeSkillGroup)
    const counts = { all: toolTab.length, included: 0, demand: 0, excluded: 0, conditional: 0 }
    for (const row of toolTab) counts[statusOf(row)]++
    const tools = toolTab.filter(row => (toolStatus === 'all' || statusOf(row) === toolStatus) && matches(row, toolQuery, 'all'))
    const skills = skillTab.filter(row => matches(row, skillQuery, skillStatus))
    const displayedActual = showActual ? currentRecord?.actual : undefined
    const budgetReady = budgetStatus === 'ready'
    const sameScope = data.presetId === presetId && data.workspaceId === workspaceId
    const budgetVisible = sameScope && !!data.budget
    const visibleBudget = showActual ? displayedActual?.budget : budgetVisible ? data.budget : undefined
    const breakdown = budgetRows(visibleBudget)
    const n = value => Number(value || 0).toLocaleString('zh-CN')
    const labelGroup = value => ({ builtin: '内置工具', plugin: '插件工具', mcp: 'MCP 工具', unknown: '其他来源', global: '全局技能', workspace: '工作区技能' })[value] || value || '其他'
    const delta = value => `${value > 0 ? '+' : ''}${n(value)}`
    const tokenSum = keys => (data.budget?.breakdown || []).reduce((total, row) => total + (keys.includes(row.key) ? row.tokens : 0), 0)
    const categoryCounts = data.budget?.categoryCounts || {}
    const countLabel = key => data.budget?.unresolvedCategories?.includes(key)
      ? (categoryCounts[key] ? `${n(categoryCounts[key])} 项已确认` : '待确认')
      : `${n(categoryCounts[key])} 项`
    const actualCounts = displayedActual?.budget?.categoryCounts
    const hasRunCode = displayedActual?.budget?.breakdown?.some(row => row.key === 'run-code')
    const actualCountText = actualCounts && (Object.values(actualCounts).some(Boolean) || !displayedActual.budget.count)
      ? `工具 ${n(Math.max(0, actualCounts.tool - Number(actualCounts.runCode == null && !!hasRunCode)))} · MCP 工具 ${n(actualCounts.mcp)} · 技能 ${n(actualCounts.skill)}${actualCounts.runCode || hasRunCode ? ' · run_code 入口 1' : ''}`
      : hasRunCode ? 'run_code 入口 1' : ''
    const budgetMessage = budgetStatus === 'loading' ? '正在更新首请求预算…' : '当前预算不可用'
    const fee = value => new Intl.NumberFormat('zh-CN', { style: 'decimal', minimumFractionDigits: 2, maximumFractionDigits: 4, signDisplay: 'exceptZero' }).format(value)
    const fees = data.pricing?.minimum == null ? data.pricing?.status || '暂无适用费率'
      : h('span', { className: 'dcm-fees' },
        data.pricing.minimum === data.pricing.maximum ? fee(data.pricing.minimum) : `${fee(data.pricing.minimum)} ～ ${fee(data.pricing.maximum)}`,
        h('small', { className: 'dcm-currency-code' }, data.pricing.currency))
    const validGitHubRepository = value => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(value)
      || /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:\/tree\/.+)?\/?$/.test(value)
    const discoveryFeedback = (discoveryError || feedback) && h('div', {
      className: 'dcm-discovery-error' + (discoveryError ? '' : feedback.warning ? ' warning' : feedback.pending ? ' pending' : ' success'),
      role: discoveryError ? 'alert' : 'status' },
      h('span', null, discoveryError || feedback.message),
      h('button', { type: 'button', onClick: () => { setDiscoveryError(''); setFeedback(null) }, 'aria-label': '关闭提示', title: '关闭提示' }, '×'))
    function searchDiscovery(value, source = skillSource) {
      if (source === 'github' && value.trim() && !validGitHubRepository(value.trim())) {
        clearTimeout(debounce.current)
        searchSeq.current++
        setResults([])
        setSearching(false)
        setDiscoveryError('请输入精确的 GitHub owner/repo 或公开仓库 URL')
        return
      }
      search(value, source)
    }

    function selectBudget(nextPreset, nextWorkspace, nextDraft) {
      setSelection({ presetId: nextPreset, workspaceId: nextWorkspace })
      load({ presetId: nextPreset, workspaceId: nextWorkspace, ...(nextDraft ? { draft: nextDraft } : {}) }, true)
    }

    function selectWorkspace(nextWorkspace) {
      const nextOptions = sessionPicker.options(sessions, archivedSessionIds, archivedFilter, t, workspaces, nextWorkspace)
      dispatchRecordSelection({ type: 'select', sessionId: nextOptions.some(row => row.id === sessionId) ? sessionId : null })
      selectBudget(presetId, nextWorkspace, presetId === data.presetId && changed ? draft : undefined)
    }

    const heading = h('header', { className: 'dcm-head' },
        h('div', { className: 'dcm-heading-main' },
          h('h1', null, 'Agent 能力管理'),
          h('div', { className: 'dcm-controls' },
          h('label', null, 'Agent 预设',
            h('select', {
              value: presetId, disabled: busy,
              onChange: e => selectBudget(e.target.value, workspaceId),
            }, ...(data.presets || []).map(p => h('option', {
              key: p.id, value: p.id, disabled: p.available === false,
            }, `${p.name}${p.available === false ? `（不可用：${p.reason || '无法加载'}）` : ''}`)))),
          h('label', null, '预算工作区',
            h('select', {
              value: workspaceId, disabled: busy,
              onChange: e => selectWorkspace(e.target.value),
            }, h('option', { value: '' }, '无工作区'), ...(data.workspaces || []).map(w => h('option', { key: w.id, value: w.id }, w.name)))),
          h('label', null, '核对会话', h('select', {
            'aria-label': '核对首请求的会话', value: sessionId || '',
            onChange: event => dispatchRecordSelection({ type: 'select', sessionId: event.target.value }),
          }, h('option', { value: '' }, '选择会话核对'), ...sessionOptions.map(row => h('option', { key: row.id, value: row.id }, row.label)))))),
        h('div', { className: 'dcm-heading-tools' },
          h('a', { className: 'dcm-repository', href: 'https://github.com/crocketc/dsh-capability-manager', target: '_blank', rel: 'noreferrer', title: '打开 Agent 能力管理 GitHub 仓库', 'aria-label': '打开 Agent 能力管理 GitHub 仓库' },
            h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { fill: 'currentColor', d: 'M12 .5C5.65.5.5 5.75.5 12.23c0 5.18 3.3 9.57 7.88 11.12.58.11.79-.26.79-.57v-2.17c-3.2.71-3.87-1.39-3.87-1.39-.53-1.36-1.28-1.72-1.28-1.72-1.05-.74.08-.73.08-.73 1.16.08 1.77 1.22 1.77 1.22 1.03 1.8 2.7 1.28 3.36.98.1-.76.4-1.28.73-1.57-2.55-.3-5.23-1.3-5.23-5.8 0-1.28.45-2.32 1.2-3.14-.12-.3-.52-1.49.11-3.1 0 0 .98-.32 3.2 1.2a10.85 10.85 0 0 1 5.82 0c2.22-1.52 3.2-1.2 3.2-1.2.63 1.61.23 2.8.12 3.1.75.82 1.2 1.86 1.2 3.14 0 4.51-2.69 5.5-5.26 5.79.41.36.78 1.06.78 2.14v3.18c0 .31.21.69.8.57A11.74 11.74 0 0 0 23.5 12.23C23.5 5.75 18.35.5 12 .5z' }))),
          pluginVersion.update
            ? h('button', { type: 'button', className: 'dcm-plugin-update', onClick: updatePlugin, disabled: updatingPlugin, title: `更新来源：${pluginVersion.source || 'npm'}` }, updatingPlugin ? '正在更新…' : `新版本 ↑ ${pluginVersion.update}`)
            : h('span', { className: 'dcm-plugin-version', title: pluginVersion.detail || (pluginVersion.status === 'unsupported'
              ? 'Git 来源暂时无法精确检查更新'
              : `当前安装版本${pluginVersion.status === 'unavailable' ? '；暂时无法检查更新' : ''}`) },
            `v${pluginVersion.version || PLUGIN_VERSION}${pluginVersion.status === 'unsupported' ? ' · 无法精确检查' : ''}`),
          h('div', { className: 'dcm-actions' },
        (refreshStatus || updateProgress) && h('small', { className: 'dcm-action-status', 'aria-live': 'polite' }, updateProgress || refreshStatus),
        updateFallback && h('button', { type: 'button', className: 'dcm-button', onClick: () => ctx.pluginNavigation.openBundle(PACKAGE_NAME) }, '打开 DSH 插件管理器'),
        h('button', {
          type: 'button', className: `dcm-refresh ${refreshing ? 'is-refreshing' : ''}`,
          disabled: refreshing || busy, onClick: refreshInventory,
          title: '刷新能力清单', 'aria-label': '刷新能力清单',
        }, h('span', { 'aria-hidden': true }, '↻')),
        h('button', { className: 'dcm-primary', disabled: !changed || !budgetReady || busy || refreshing, onClick: save }, busy ? '处理中…' : '保存预设'))))

    const detailRows = visibleBudget ? [
      ...breakdown.filter(row => !['base-system', 'automatic'].includes(row.key)),
      { key: 'capability', label: 'Agent 能力小计', tokens: visibleBudget.capability, emphasis: true },
      ...breakdown.filter(row => ['base-system', 'automatic'].includes(row.key)),
      { key: 'total', label: '初始注入总量', tokens: visibleBudget.total, emphasis: true, total: true },
    ] : []
    const splitAt = Math.ceil(detailRows.length / 2)
    const detailFont = `${Math.max(9, 12 - Math.max(0, detailRows.length - 8) * 0.35)}px`
    const summary = h('section', { className: 'dcm-summary' },
      h('article', { className: 'dcm-card' },
        h('div', { className: 'dcm-card-title' },
          title('整体统计', '月度费用按每月 1,500 次模型请求、未命中缓存的输入费率估算。'),
          budgetVisible && h('span', null, `计价模型 ${data.pricing?.model || '—'} · DSH 默认`)),
        budgetVisible ? h('div', { className: 'dcm-metrics' },
          metric('工具', countLabel('tool'), `≈ ${n(tokenSum(['builtin-tools', 'plugin-tools', 'unknown-tools', 'ptc-builtin-tools', 'ptc-plugin-tools', 'ptc-unknown-tools', 'run-code']))} tok${categoryCounts.runCode > 0 ? ` · run_code 入口 ${n(categoryCounts.runCode)} 项` : ''}`),
          metric('MCP 工具', countLabel('mcp'), `≈ ${n(tokenSum(['mcp-tools', 'ptc-mcp-tools']))} tok`),
          metric('技能', countLabel('skill'), `≈ ${n(tokenSum(['skill-catalog', 'workspace-skill-catalog']))} tok`),
          h('div', { className: 'dcm-metric dcm-agent-summary' },
            h('small', null, 'Agent 能力小计'),
            h('strong', null, `${n(data.budget.capability)} tok`),
            h('small', null, `${delta(data.budget.capability - data.savedBudget.capability)} tok 较已保存`),
            h('strong', { className: 'dcm-summary-total' }, `初始注入总量 ${n(data.budget.total)} tok`)),
          metric('月度输入费用变化', fees, '较已保存 · 每月 1,500 次请求')) : empty(budgetMessage)),
      h('article', { className: 'dcm-card dcm-injection' },
        h('div', { className: 'dcm-card-title' },
          title(showActual ? '首请求注入明细 · 实际' : '首请求注入明细 · 估算', '分项 token 按插件统计范围内的注入内容估算，技能按目录条目计量。预算排除用户消息、会话历史和工作区指令。服务商报告输入量按服务商口径计量整次请求，范围更大，两个数值可能不同，不应相加。'),
          h('button', { type: 'button', className: 'dcm-button', onClick: () => dispatchRecordSelection({ type: 'toggle-view' }) }, showActual ? '查看预算' : '查看实际')),
        displayedActual && h('small', { className: 'dcm-caption' }, [
          data.presets.find(row => row.id === displayedActual.presetId)?.name ?? displayedActual.presetId,
          displayedActual.workspaceName ?? data.workspaces.find(row => row.id === displayedActual.workspaceId)?.name ?? displayedActual.workspaceId,
          [displayedActual.provider, displayedActual.model].filter(Boolean).join(' / '),
          displayedActual.inputTokens == null ? '' : `服务商报告输入 ${n(displayedActual.inputTokens)} tok`,
          actualCountText,
        ].filter(Boolean).join(' · ')),
        visibleBudget && h('div', { className: 'dcm-bar', 'aria-hidden': true }, ...breakdown.filter(row => row.tokens).map(row => h('i', {
          key: row.key, title: `${row.label} ${n(row.tokens)} tok`, style: { background: row.color, flexGrow: row.tokens },
        }))),
        visibleBudget ? h('div', { className: 'dcm-breakdown' },
          detailColumn(detailRows.slice(0, splitAt)),
          detailColumn(detailRows.slice(splitAt))) : empty(showActual
          ? currentRecord?.failed ? '无法读取实际记录' : sessionId && !currentRecord ? '正在读取实际记录…' : '暂无实际记录'
          : budgetMessage)))

    const toolGroups = ['builtin', 'plugin', 'mcp', 'unknown']
    const toolPanel = h('section', { className: 'dcm-card dcm-list' }, h('div', { className: 'dcm-listhead' }, h('h2', null, '工具'),
      tabs(toolGroups.map(group => [group, labelGroup(group)]), activeToolGroup, setToolGroup),
      h(Hint, { className: 'dcm-summary', text: [
        labelGroup(activeToolGroup), ...Object.entries(labels).map(([key, label]) => `${label}    ${counts[key]} 项`),
        `合计    ${counts.all} 项`, '根据当前预设及配置估算',
      ].join('\n') }, `${counts.included} / ${counts.all} 进入首请求 ⓘ`)),
      h('div', { className: 'dcm-filter' }, h('input', { type: 'search', value: toolQuery, placeholder: '搜索名称、说明或来源', onChange: e => setToolQuery(e.target.value), 'aria-label': '搜索工具' }), h('select', {
        value: toolStatus, onChange: event => setToolStatus(event.target.value), 'aria-label': '按首请求状态筛选',
      }, Object.entries({ all: '全部状态', ...labels }).map(([key, label]) =>
        h('option', { key, value: key }, `${label}（${counts[key]}）`)))),
      h('div', { className: 'dcm-scroll', role: 'region', 'aria-label': '工具列表' }, tools.length ? tools.map(row => itemRow(row, 'tool')) : empty('没有符合条件的工具')))

    const skillContent = activeSkillGroup === 'discover' ? h('div', { className: 'dcm-discover' }, h('div', { className: 'dcm-filter' }, h('select', { value: skillSource, onChange: e => { setSkillSource(e.target.value); setDiscoveryError(''); searchDiscovery(discoverQuery, e.target.value) }, 'aria-label': '发现技能来源' }, h('option', { value: 'skills.sh' }, 'skills.sh'), h('option', { value: 'github' }, 'GitHub 仓库')), h('input', { type: 'search', value: discoverQuery, placeholder: skillSource === 'github' ? 'owner/repo 或公开 GitHub 仓库 URL' : '搜索技能关键词', onChange: e => { setDiscoverQuery(e.target.value); searchDiscovery(e.target.value) }, 'aria-label': skillSource === 'github' ? '输入 GitHub 仓库' : '搜索技能关键词' })), discoveryFeedback, h('div', { className: 'dcm-target' }, h('span', null, '导入到'), h('select', { value: target, onChange: e => setTarget(e.target.value) }, h('option', { value: 'global' }, 'DSH 全局技能'), h('option', { value: 'workspace', disabled: !workspaceId }, '当前工作区技能'))), h('div', { className: 'dcm-scroll' }, searching ? empty('正在搜索…') : results.length ? results.map(row => h('div', { className: 'dcm-row', key: row.id }, h('div', { className: 'dcm-row-info' }, h('strong', null, row.name), h('small', null, row.description || ''), h('small', null, `${row.source || skillSource} · ${row.repository || ''}${row.path ? `/${row.path}` : ''}`)), h('button', { className: 'dcm-button', disabled: busy || !budgetReady, onClick: () => importSkill(row) }, '导入'))) : empty(skillSource === 'github' ? '输入公开 GitHub 仓库查看可导入技能' : '输入关键词搜索技能目录')))
        : h(React.Fragment, null, h('div', { className: 'dcm-filter' }, h('input', { type: 'search', value: skillQuery, placeholder: '搜索名称、说明或来源', onChange: e => setSkillQuery(e.target.value), 'aria-label': '搜索技能' }), statusFilter(skillStatus, setSkillStatus)), h('div', { className: 'dcm-scroll', role: 'region', 'aria-label': '技能列表' }, skills.length ? skills.map(row => itemRow(row, 'skill')) : empty(skillTab.length ? '没有符合条件的技能' : activeSkillGroup === 'global' ? '暂无全局技能' : '当前工作区暂无技能')))
    const skillPanel = h('section', { className: 'dcm-card dcm-list' }, h('div', { className: 'dcm-listhead' }, h('h2', null, '技能'),
      tabs([['global', '全局技能'], ['workspace', '工作区技能'], ...(supportsSkills ? [['discover', '发现技能']] : [])], activeSkillGroup, setSkillGroup),
      h('span', null, `${skillTab.filter(x => x.enabled).length} / ${skillTab.length} 已启用`)),
      folderMessage && h('div', { className: 'dcm-folder-message', role: 'status' }, folderMessage),
      skillContent)

    return h('main', { className: 'dcm' }, h(Style), heading, error ? h('div', { className: 'dcm-error', role: 'alert' }, error) : null, notice ? h('div', { className: 'dcm-notice', role: 'status' }, notice) : null,
      !budgetReady && budgetVisible && h('p', { className: 'dcm-snapshot-status dcm-muted', role: 'status' },
        budgetStatus === 'loading' ? '正在更新预算，暂显示上次结果' : '预算更新失败，仍显示上次结果'),
      sameScope ? h('div', { className: 'dcm-dashboard' }, summary, toolPanel, skillPanel) : empty(budgetMessage))

    function metric(label, value, detail) {
      return h('article', { className: 'dcm-metric', key: label }, h('small', null, label), h('strong', null, value), h('small', null, detail))
    }
    function title(label, help) {
      return h('h2', null, label, h('button', { type: 'button', className: 'dcm-help', title: help, 'aria-label': help }, '!'))
    }
    function budgetRow(row) {
      return h('div', { className: `dcm-breakrow ${row.emphasis ? 'dcm-emphasis' : ''} ${row.total ? 'dcm-total' : ''}`, key: row.key },
        h('span', null, row.color && h('i', { style: { background: row.color } }), row.label),
        h('strong', null, `${n(row.tokens)} tok`))
    }
    function detailColumn(rows) {
      return h('div', { className: 'dcm-breakcolumn', style: { '--row-count': rows.length, '--detail-font': detailFont } },
        ...rows.map(budgetRow))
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
      const provider = kind === 'tool' ? row.provider || row.source || '来源未知' : row.source
      const state = statusOf(row)
      const toolStatus = kind === 'tool' ? labels[state] : undefined
      const explanation = row.fixed ? 'PTC 固定执行入口，当前预设不可关闭' : row.reason
      const cost = `工具声明估算约 ${n(row.tokens)} tok，当前${state === 'included' ? '已' : '未'}计入首请求预算`
      return h('div', { className: 'dcm-row', key: `${kind}:${row.name}` },
        h('div', { className: 'dcm-row-info' },
          h('div', { className: 'dcm-row-title' }, h('strong', { title: row.name }, row.name), provider ? h('small', { className: 'dcm-source', title: provider }, provider) : null),
          h('small', { title: row.description || '' }, row.description || '无说明'),
          kind === 'skill' && row.reason ? h('small', { className: 'dcm-source-status' }, row.reason) : null),
        kind === 'tool'
          ? h(Hint, { className: 'dcm-tokens' + (state === 'included' ? '' : ' dim'), text: cost }, `≈${n(row.tokens)} tok`)
          : h('span', { className: 'dcm-tokens' },
            row.directory && h('button', { className: 'dcm-folder', type: 'button', title: '打开技能文件夹\n' + row.directory,
              'aria-label': '打开技能文件夹 ' + row.name, disabled: !!openingFolder, onClick: () => openFolder(row) }, openingFolder === row.directory ? '…' : '↗'),
            `≈${n(row.tokens)} tok`),
        kind === 'tool' && (row.fixed || row.available === false)
          ? h(Hint, { className: 'dcm-fixed ' + state, text: [toolStatus, explanation].filter(Boolean).join('\n') }, toolStatus)
            : h('button', { type: 'button', role: 'switch', className: `dcm-switch ${row.enabled ? 'on' : ''}`, 'aria-checked': !!row.enabled, 'aria-label': `${row.enabled ? '关闭' : '启用'} ${row.name}`, disabled: row.available === false || busy || !budgetReady || !sameScope, title: kind === 'tool' && !row.enabled ? '不进首请求，当前预设已关闭' : toolStatus ?? row.reason, onClick: () => toggle(kind, row) }, h('span')))
    }
  }

  function Style() {
    return h('style', null, `.dcm{--ink:#17243a;--muted:#68768a;--line:#dce3ed;--accent:#2867c8;color:var(--ink);font:14px/1.4 Inter,"Segoe UI",sans-serif;height:100%;min-height:0;padding:14px 16px;box-sizing:border-box;display:flex;flex-direction:column;overflow:auto;container-type:inline-size;background:#f3f6fa}
.dcm *{box-sizing:border-box}
.dcm-head{display:flex;align-items:center;justify-content:space-between;gap:30px;margin-bottom:8px;min-width:0}
.dcm-heading-main{display:flex;align-items:center;gap:30px;min-width:0;flex:1}
.dcm-heading-tools{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:none;min-width:0}
.dcm h1{font-size:20px;margin:0;white-space:nowrap}
.dcm h2{font-size:15px;margin:0}
.dcm-muted{color:var(--muted);font-size:11px;margin:4px 0 0}
.dcm-controls{display:flex;align-items:flex-end;justify-content:flex-end;gap:10px;flex-wrap:wrap}
.dcm-controls label{display:grid;gap:3px;font-size:10px;color:var(--muted)}
.dcm select,.dcm input{min-width:125px;border:1px solid #bbc9da;border-radius:7px;padding:6px 8px;background:white;color:var(--ink);font:inherit}
.dcm button{font:inherit;cursor:pointer}
.dcm-actions{display:flex;align-items:center;justify-content:flex-end;gap:7px;min-height:34px}
.dcm-action-status{margin-right:auto;color:var(--muted);font-size:11px}
.dcm-repository{display:grid;place-items:center;width:27px;height:27px;border-radius:50%;background:#eef2f7;color:#536276}
.dcm-repository:hover,.dcm-repository:focus-visible{background:#e3ecfa;color:#225fbd}
.dcm-repository svg{width:16px;height:16px;display:block}
.dcm-plugin-version{font-size:11px;color:#626d7c;white-space:nowrap}
.dcm-plugin-update{border:1px solid #d5d8de;border-radius:999px;background:#fff;color:#6e747e;padding:5px 10px;font-size:11px;white-space:nowrap}
.dcm-plugin-update:hover,.dcm-plugin-update:focus-visible{background:#f4f7fb;color:#245bb1}
.dcm-primary,.dcm-button{border:1px solid #c7d2e1;border-radius:7px;padding:6px 11px;background:#fff;color:#24344b}
.dcm-primary{background:#2867c8;border-color:#2867c8;color:white;font-weight:600}
.dcm button:disabled{opacity:.48;cursor:not-allowed}
.dcm-refresh{width:30px;height:30px;display:grid;place-items:center;border:1px solid #c7d2e1;border-radius:7px;background:white;color:#24344b;font-size:19px;line-height:1}
.dcm-refresh.is-refreshing span{animation:dcm-spin .8s linear infinite}
@keyframes dcm-spin{to{transform:rotate(360deg)}}
.dcm-dashboard{flex:1;min-height:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:minmax(0,1fr) minmax(0,2fr);gap:8px}
.dcm-summary{grid-column:1/-1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;min-height:0;align-items:stretch}
.dcm-card{background:#fff;border:1px solid var(--line);border-radius:11px;box-shadow:0 2px 8px #24395408;min-width:0}
.dcm-summary>.dcm-card{padding:9px 11px;min-height:0;overflow:hidden}
.dcm-summary>.dcm-card:first-child{display:flex;flex-direction:column}
.dcm-card-title,.dcm-listhead{display:flex;align-items:center;justify-content:space-between;gap:7px;min-width:0}
.dcm-card-title h2{margin-right:auto;white-space:nowrap}
.dcm-card-title>span,.dcm-listhead>span{font-size:10px;color:var(--muted)}
.dcm-card-title select,.dcm-card-title .dcm-button{font-size:10px;padding:3px 5px;min-width:0;max-width:110px}
.dcm-help{margin-left:4px;border:0;border-radius:50%;height:15px;width:15px;padding:0;background:#e7edf4;color:#58697e;font-size:10px!important}
.dcm-metrics{display:grid;flex:1;min-height:0;grid-template-columns:repeat(6,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));gap:6px;margin:7px 0 0}
.dcm-metric{grid-column:span 2;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:6px 7px;border:1px solid var(--line);border-radius:8px;background:#f8fafc;min-width:0;overflow:hidden}
.dcm-metric:nth-child(n+4){grid-column:span 3}
.dcm-metric small{display:block;color:var(--muted);font-size:clamp(9px,1.1vh,13px);line-height:1.2;overflow-wrap:anywhere}
.dcm-metric strong{display:block;font-size:clamp(14px,2.4vh,24px);line-height:1.1;margin:3px 0;overflow-wrap:anywhere}
.dcm-agent-summary{display:flex;flex-direction:column;justify-content:center;gap:clamp(0px,.35vh,3px)}
.dcm-agent-summary strong{font-weight:700}
.dcm-agent-summary .dcm-summary-total{padding-top:2px;border-top:1px solid var(--line);color:var(--ink);font-size:clamp(14px,2.4vh,24px);font-weight:700}
.dcm-fees{white-space:nowrap;font-size:.9em}
.dcm-currency-code{font-size:.68em;color:var(--muted);font-weight:500;margin-left:4px}
.dcm-injection{display:flex;flex-direction:column;min-height:0;contain:size}
.dcm-injection .dcm-bar{flex:none}
.dcm-injection .dcm-breakdown{flex:1;min-height:0}
.dcm-bar{display:flex;height:6px;flex:none;border-radius:7px;overflow:hidden;background:#e9eef5;margin:6px 0}
.dcm-bar i{flex-basis:0}
.dcm-breakdown{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 12px;margin:0}
.dcm-breakcolumn{display:grid;grid-template-rows:repeat(var(--row-count),minmax(0,1fr));min-width:0;min-height:0;overflow:hidden}
.dcm-breakrow{display:flex;align-items:center;justify-content:space-between;gap:4px;min-width:0;overflow:hidden;border-bottom:1px solid #edf0f5;padding:0;font-size:var(--detail-font,11px);line-height:1.2}
.dcm-breakrow>span{display:flex;align-items:center;gap:4px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcm-breakrow i{display:block;flex:none;width:7px;height:7px;border-radius:2px}
.dcm-breakrow strong{flex:none;white-space:nowrap;font-size:inherit}
.dcm-emphasis{font-weight:700;border-top:1px solid var(--line)}
.dcm-total{border-top:1px solid var(--line);border-bottom:0}
.dcm-caption{display:block;flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:9px;margin-top:3px}
.dcm-list{display:flex;flex-direction:column;min-height:0;overflow:hidden}
.dcm-listhead{padding:7px 9px 0;justify-content:flex-start;flex-wrap:wrap}
.dcm-listhead>span{margin-left:auto;white-space:nowrap}
.dcm-listhead .dcm-tabs{padding:0;gap:8px;border:0}
.dcm-filter{display:flex;gap:7px;padding:5px 8px;border-bottom:1px solid var(--line)}
.dcm-filter input{flex:1;min-width:0;padding:5px 7px;font-size:11px}
.dcm-filter select{min-width:90px;padding:5px;font-size:11px}
.dcm-scroll{flex:1;min-height:0;overflow:auto;padding:3px 9px 8px;overscroll-behavior:contain}
.dcm-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:9px;padding:6px 2px;border-bottom:1px solid #edf0f5}
.dcm-row-info{min-width:0;display:flex;flex-direction:column}
.dcm-row-title{display:flex;align-items:baseline;gap:6px;min-width:0}
.dcm-row-info strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.dcm-row-title strong{flex:0 1 auto}
.dcm-row-info small{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px}
.dcm-row-info .dcm-source{flex:none;max-width:38%;font-size:9px;color:#718096}
.dcm-tokens,.dcm-fixed{font-size:10px;color:var(--muted);white-space:nowrap}
.dcm-switch{width:36px;height:21px;border:0;border-radius:12px;padding:2px;background:#cbd3df;transition:background .15s}
.dcm-switch span{display:block;width:17px;height:17px;border-radius:50%;background:white;box-shadow:0 1px 3px #0003;transition:transform .15s}
.dcm-switch.on{background:#2867c8}
.dcm-switch.on span{transform:translateX(15px)}
.dcm-tabs{display:flex;gap:12px;padding:4px 9px;border-bottom:1px solid var(--line);overflow:auto;flex:none}
.dcm-tabs button{border:0;border-bottom:2px solid transparent;background:none;color:var(--muted);padding:4px 1px;white-space:nowrap;font-size:11px}
.dcm-tabs button.active{color:var(--accent);border-color:var(--accent);font-weight:600}
.dcm-hint{cursor:help}
.dcm-hint:hover,.dcm-hint:focus{text-decoration:underline dashed;text-underline-offset:3px}
.dcm .dcm-pop{position:fixed;z-index:9999;width:min(245px,94vw);padding:10px 13px;border:1px solid var(--line);background:Canvas;color:CanvasText;font-size:12px;line-height:1.65;font-weight:400;text-align:left;white-space:pre-line;overflow-wrap:anywhere;border-radius:8px;box-shadow:0 6px 24px #13294526;pointer-events:none}
.dcm-pop::first-line{font-weight:650}
.dcm-fixed{justify-self:end}
.dcm-fixed.excluded{color:#64748b}
.dcm-fixed.included{color:#15803d}
.dcm-fixed.demand,.dcm-folder{color:#2563eb}
.dcm-fixed.conditional{color:#b45309}
.dcm-tokens.dim{opacity:.8}
.dcm-row:has(.dcm-hint){grid-template-columns:minmax(0,1fr) auto 62px}
.dcm-row .dcm-switch{justify-self:end}
.dcm-folder{background:none;border:0;padding:0 5px;cursor:pointer;font-size:16px!important;color:var(--muted)}
.dcm-folder:hover{background:#dbeafe;color:#2563eb;border-radius:4px}
.dcm-folder-message{padding:6px;overflow-wrap:anywhere;user-select:text;font-size:11px}
.dcm-discovery-error.success{background:#eefaf1;border-color:#b8e5bf;color:#166534}
.dcm-discovery-error.pending{background:#eff6ff;border-color:#bfdbfe;color:#1d4ed8}
.dcm-discovery-error.warning{background:#fffbeb;border-color:#fde68a;color:#92400e}
@media(prefers-color-scheme:dark){.dcm-fixed.excluded{color:#afbed4}.dcm-fixed.included{color:#63d699}.dcm-fixed.demand{color:#80b2ff}.dcm-fixed.conditional{color:#ffb361}}
.dcm-discover{display:flex;flex:1;min-height:0;flex-direction:column}
.dcm-discovery-error{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:7px 9px;border:1px solid #f0c4bf;border-radius:7px;background:#fff0ee;color:#9c2f26;font-size:11px;line-height:1.35}
.dcm-discovery-error button{flex:none;border:0;background:transparent;color:inherit;font-size:16px;line-height:1;cursor:pointer}
.dcm-target{display:flex;align-items:center;gap:8px;padding:5px 9px;color:var(--muted);font-size:11px}
.dcm-target select{padding:4px;min-width:0}
.dcm-empty{padding:16px 4px;color:var(--muted);font-size:11px}
.dcm-error,.dcm-notice{padding:7px 10px;margin:0 0 8px;border-radius:7px;font-size:11px}
.dcm-error{color:#9c2f26;background:#fff0ee;border:1px solid #f0c4bf}
.dcm-notice{color:#24623c;background:#effaf2;border:1px solid #c7e7ce}
@media(max-width:850px){.dcm{padding:12px}.dcm-head{align-items:stretch;flex-direction:column;gap:7px}.dcm-heading-main{justify-content:space-between;gap:14px;flex-wrap:wrap}.dcm-heading-tools{justify-content:flex-end;flex-wrap:wrap}.dcm-controls{justify-content:flex-start}.dcm-dashboard{display:flex;flex-direction:column;min-height:0}.dcm-summary{flex:none;grid-template-columns:1fr}.dcm-summary>.dcm-card{min-height:140px}.dcm-summary>.dcm-card:first-child{min-height:190px}.dcm-injection{min-height:175px;contain:none}.dcm-metrics{grid-template-columns:repeat(6,minmax(0,1fr));grid-template-rows:repeat(2,minmax(64px,auto))}.dcm-metric{grid-column:span 2}.dcm-metric:nth-child(n+4){grid-column:span 3}.dcm-list{height:42vh;min-height:240px;flex:none}}
@container (max-width:640px){.dcm-dashboard{display:flex;flex-direction:column}.dcm-summary{grid-template-columns:1fr}.dcm-list{min-height:230px;flex:none}.dcm-breakdown{gap:0 8px}}
`)
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ID, locale: 'workspace' }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: ID, label: 'Agent能力管理' }, function Icon() { return h('span', { 'aria-hidden': true, className: 'dcm-sidebar-icon' }, '◈') }))
}

return { inject, apply, sessionPicker }
} })
