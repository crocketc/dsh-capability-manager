import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import manifest from '../package.json' with { type: 'json' }
import { openPolicyStore } from './policy.js'
import { applyScopedToolVisibility, applySkillVisibility, canManageTool, hasWindowsGate, inspectPreset, isWorkspaceSkill, preview, readDefinitions, textOf } from './host.js'
import { quoteMonthly } from './pricing.js'
import { formatBudget, readInitial, sdkDeclarations } from './accounting.js'
import { importSkill, searchSkills } from './discovery.js'
import { formatGitHubComparison } from './plugin-update.js'
import { invalidateToolSourceCache, resolveToolSources, sourceForDefinition } from './tool-sources.js'
import { resolveToolManagerPolicy } from './tool-manager-policy.js'

export const name = 'dsh-capability-manager'
export const inject = ['connection', 'agentPresets', 'agents', 'workspaceRegistry', 'skills', 'tools', 'systemPrompt', 'agentDefaultModel', 'llm', 'pluginManager']

const presetNames = { standard: '标准模式', ptc: 'PTC 模式', minimal: '极简模式', cordis: '创造模式', creative: '创造模式' }
const globalHome = () => resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))

async function usingPreset(ctx, id, read) {
  const lease = await ctx.agentPresets.acquireScope(id)
  try {
    return await read(lease.key)
  } finally {
    await lease[Symbol.asyncDispose]()
  }
}

function makeError(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function validatedPolicy(draft, saved, tools, skills) {
  if (!draft || typeof draft !== 'object') throw makeError('提交后才能保存预设')
  const clean = {}
  for (const [field, rows] of [
    ['disabledTools', tools], ['enabledTools', tools], ['disabledSkills', skills], ['enabledSkills', skills],
  ]) {
    if (!Array.isArray(draft[field]) || draft[field].length > 10_000 ||
        draft[field].some(value => typeof value !== 'string' || !value || value.length > 256)) {
      throw makeError('无效的能力清单')
    }
    const editable = new Set(rows.filter(row => row.available && !row.fixed).map(row => row.name))
    clean[field] = [...new Set([...saved[field].filter(value => !editable.has(value)), ...draft[field].filter(value => editable.has(value))])]
  }
  return { ...clean, importedSkills: saved.importedSkills }
}

export async function apply(ctx) {
  const home = globalHome()
  const store = await openPolicyStore(join(home, 'dsh-capability-manager.json'))
  const policies = new WeakMap()
  const firstSystemSections = new WeakMap()
  const previewing = new WeakSet()
  const collected = new WeakSet()
  const recording = new Map()
  const recordsDir = join(home, 'capability-manager-first-requests')
  const settingRestrictions = new WeakMap()
  const removedOnDispose = new Set()
  let toolRegistryRevision = 0
  const refreshSkillMethods = applySkillVisibility(ctx.skills, scope => policies.get(scope))
  const restoreToolView = applyScopedToolVisibility(ctx.tools, scope => policies.get(scope))
  ctx.effect(() => () => {
    refreshSkillMethods()
    restoreToolView()
    for (const dispose of removedOnDispose) dispose()
  }, 'capability-manager.runtime')
  ctx.on('tools/change', () => {
    toolRegistryRevision++
    invalidateToolSourceCache()
  })

  function bind(agent) {
    const presetId = ctx.agentPresets.composedPreset(agent.ctx)
    const previous = settingRestrictions.get(agent)
    if (previous) {
      previous()
      settingRestrictions.delete(agent)
    }
    policies.delete(agent)
    if (!presetId) {
      return
    }
    const policy = store.get(presetId)
    const availableTools = readDefinitions(ctx.tools, agent)
    const view = ctx.tools.view?.(agent)
    const windowsGate = hasWindowsGate(ctx.tools, availableTools)
    const deny = availableTools.filter(tool => policy.disabledTools.includes(tool.name)
      && (view?.restrictableNames?.has(tool.name) ?? true)
      && canManageTool(tool, view?.registrations.get(tool.name), windowsGate)).map(tool => tool.name)
    if (deny.length) {
      const releaseMask = agent.ctx.tools.restrict({ deny })
      const dispose = () => {
        removedOnDispose.delete(dispose)
        releaseMask()
      }
      removedOnDispose.add(dispose)
      settingRestrictions.set(agent, dispose)
    }
    policies.set(agent, {
      ...policy,
      supportsSkills: availableTools.some(tool => tool.name === 'skill') && !policy.disabledTools.includes('skill'),
    })
  }

  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'startup' || source === 'clear') bind(agent)
  })
  ctx.on('agent-preset/selected', id => {
    const agent = ctx.agents.get(id)
    if (agent) bind(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = agent && settingRestrictions.get(agent)
    if (dispose) dispose()
  })
  ctx.on('system-prompt/assemble', async (presentation, { scope }, next) => {
    const result = await next()
    if (scope && policies.has(scope) && !previewing.has(scope) && !collected.has(scope) && !firstSystemSections.has(scope)) {
      firstSystemSections.set(scope, result.sections.map(section => ({
        name: section.name, text: textOf(section, result.variables),
      })).filter(section => section.text))
    }
    return result
  })
  const recordPath = id => typeof id === 'string' && /^session-[a-z0-9-]{8,120}$/i.test(id)
    ? join(recordsDir, `${id}.json`) : undefined

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message' || session.header.isSeeded || !recordPath(session.id)) return
    const agent = ctx.agents.get(session.id)
    if (!agent || !policies.has(agent) || collected.has(agent) || recording.has(session.id)) return
    const task = recordFirstRequest(agent, session)
    recording.set(session.id, task)
    void task.catch(error => ctx.logger.warn(`Agent capability record: ${String(error)}`))
      .finally(() => recording.delete(session.id))
  })

  async function recordFirstRequest(agent, session) {
    const sections = firstSystemSections.get(agent)
    const definitions = readDefinitions(ctx.tools, agent)
    const sources = await resolveToolSources(ctx, agent.ctx, definitions)
    const groups = new Map(definitions.map(tool => [tool.name, sourceForDefinition(sources, tool).group]))
    const workspace = ctx.workspaceRegistry.list().find(row => row.sessionIds.includes(session.id))
    const workspaceSkillNames = new Set((await ctx.skills.list({ scope: agent, cwd: session.header.cwd }))
      .filter(isWorkspaceSkill).map(skill => skill.name))
    const measured = readInitial(session.ownEvents(), {
      presetId: session.header.agentPreset ?? ctx.agentPresets.composedPreset(agent.ctx),
      workspaceId: workspace?.id ?? '',
      groupByName: groups, firstSystemSections: sections, workspaceSkillNames,
      baseSectionNames: sections?.filter(section => !section.name.startsWith('tool')).map(section => section.name)
        ?? ['harness:identity', 'deployment:persona-prefix', 'deployment:persona-suffix'],
    })
    if (!measured) return
    const record = {
      presetId: measured.presetId, workspaceId: measured.workspaceId, workspaceName: workspace?.title,
      model: measured.request.model, provider: measured.request.provider,
      inputTokens: measured.measured.totals.providerUsageInputTokens,
      budget: formatBudget(measured, measured.count),
    }
    await mkdir(recordsDir, { recursive: true })
    const file = recordPath(session.id)
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx' })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
    collected.add(agent)
    firstSystemSections.delete(agent)
    return record
  }

  async function getRecord(id) {
    const file = recordPath(id)
    if (!file) return undefined
    try {
      const pending = recording.get(id)
      if (pending) return await pending
      return JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') ctx.logger.warn(`Agent capability record read: ${String(error)}`)
      return undefined
    }
  }

  async function state(body, save = false) {
    const all = await ctx.agentPresets.list()
    const presets = all.map(preset => ({
      id: preset.id, name: preset.name ?? presetNames[preset.id] ?? preset.id,
      available: !preset.broken, reason: preset.broken,
    }))
    const allWorkspaces = ctx.workspaceRegistry.list()
    const workspaces = allWorkspaces.map(workspace => ({ id: workspace.id, name: workspace.title }))
    const activeWorkspace = allWorkspaces.find(workspace => workspace.sessionIds.includes(body.sessionId))
    const workspaceId = body.workspaceId ?? activeWorkspace?.id ?? ''
    const workspace = allWorkspaces.find(row => row.id === workspaceId)
    if (workspaceId && !workspace) throw makeError('所选工作区不存在')
    const presetId = body.presetId || ctx.agentPresets.defaultId || presets.find(preset => preset.available)?.id || ''
    const preset = presets.find(row => row.id === presetId)
    if (body.presetId && !preset) throw makeError('所选 Agent 预设不存在')
    const policy = store.get(presetId)
    const actual = await getRecord(body.sessionId)
    const shell = { presets, presetId, workspaces, workspaceId, policy, toolRegistryRevision, actual }
    const emptyBudget = { count: 0, categoryCounts: { tool: 0, mcp: 0, skill: 0, runCode: 0 }, capability: 0, total: 0, breakdown: [] }
    if (!preset?.available) {
      if (save) throw makeError(preset?.reason ?? '当前没有可用的 Agent 预设')
      return { ...shell, tools: [], skills: [], budget: emptyBudget, savedBudget: emptyBudget,
        supportsSkills: false, pricing: { status: '默认模型不可用' } }
    }

    let model
    let pricingError = false
    try { model = ctx.agentDefaultModel.currentSelection() } catch { pricingError = true }
    return usingPreset(ctx, presetId, async scope => {
      let windowsSettings
      try {
        windowsSettings = JSON.parse(await readFile(join(home, 'dsh-windows-mcp.settings.json'), 'utf8')).plugin
      } catch (error) {
        if (error.code !== 'ENOENT') ctx.logger.debug(`Windows MCP settings: ${String(error)}`)
      }
      const facts = await inspectPreset(ctx, scope, workspace?.path, model, windowsSettings)
      const managerPolicy = await resolveToolManagerPolicy(ctx, scope, presetId, facts.defaults, home)
      facts.toolManagerPolicy = managerPolicy
      let liveAgent
      let liveModel
      let resolvedToolSet
      try {
        liveAgent = body.sessionId ? ctx.agents.get(body.sessionId) : undefined
        const agentPreset = liveAgent && ctx.agentPresets.composedPreset(liveAgent.ctx)
        liveModel = liveAgent?.model?.current?.()
        const sameWorkspace = activeWorkspace
          ? activeWorkspace.id === workspaceId && liveAgent?.session?.header?.cwd === workspace?.path
          : !workspaceId && !activeWorkspace
        if (liveAgent && agentPreset === presetId && sameWorkspace) {
          if (liveModel?.provider && liveModel?.model && typeof restoreToolView.resolve === 'function') {
            resolvedToolSet = await restoreToolView.resolve({
              agent: liveAgent, modelSelection: liveModel, signal: new AbortController().signal,
            })
            facts.previewScope = liveAgent
            facts.resolvedToolSet = resolvedToolSet
            facts.model = liveModel
          } else {
            facts.conditionalNames = new Set(facts.defaults.map(tool => tool.name))
          }
        }
      } catch {
        if (liveAgent) facts.conditionalNames = new Set(facts.defaults.map(tool => tool.name))
      }
      if (body.sessionId && !resolvedToolSet) {
        facts.conditionalNames = new Set([
          ...(facts.conditionalNames ?? []), ...facts.defaults.map(tool => tool.name),
        ])
      }
      const sourceDefinitions = [...facts.defaults]
      const resolvedDefinitions = resolvedToolSet?.view?.(liveAgent)?.values?.()
      if (resolvedDefinitions) {
        const known = new Set(sourceDefinitions.map(tool => tool.name))
        for (const tool of resolvedDefinitions) if (!known.has(tool.name)) sourceDefinitions.push(tool)
      }
      const sources = await resolveToolSources(ctx, liveAgent?.ctx ?? scope, sourceDefinitions)
      const buildPreview = async previewPolicy => {
        if (facts.previewScope) previewing.add(facts.previewScope)
        try { return await preview(ctx, facts, previewPolicy, [], sdkDeclarations, sources) }
        finally { if (facts.previewScope) previewing.delete(facts.previewScope) }
      }
      try {
        const baseline = await buildPreview(policy)
        const draft = body.draft ? validatedPolicy(body.draft, policy, baseline.tools, baseline.skills) : policy
        if (save && !body.draft) throw makeError('缺少待保存的预设开关')
        const current = body.draft ? await buildPreview(draft) : baseline
        if (save) await store.save(presetId, draft)
        const budget = formatBudget({ ...current.measured, categoryCounts: current.categoryCounts }, current.count)
        const savedBudget = save ? budget : formatBudget({ ...baseline.measured, categoryCounts: baseline.categoryCounts }, baseline.count)
        let pricing
        try {
          const pricingModel = facts.model ?? model
          const present = !!pricingModel && ctx.llm.listProviders().some(provider => provider.id === pricingModel.provider)
          pricing = pricingError && !facts.model ? { status: '无法读取默认模型' } : quoteMonthly(pricingModel, budget.capability - savedBudget.capability, budget.total, present)
        } catch {
          pricing = { status: '无法读取默认模型' }
        }

        return { ...shell, policy: save ? store.get(presetId) : policy, tools: current.tools, skills: current.skills,
          supportsSkills: current.supportsSkills,
          budget, savedBudget, pricing }
      } finally {
        resolvedToolSet?.dispose?.()
      }
    })
  }

  async function pluginVersion() {
    const packageName = '@crocketc/dsh-capability-manager'
    const bundle = (await ctx.pluginManager.listBundles()).find(row => row.name === packageName)
    if (!bundle) return { version: manifest.version, status: 'unmanaged' }
    if (bundle.update === 'registry') {
      const listing = await ctx.pluginManager.listVersions(packageName)
      if (listing.status !== 'listed') return { version: bundle.version, status: 'unavailable', source: 'npm' }
      const update = listing.versions.find(row => row.bundle && !row.deprecated && !row.incompatible && !row.prerelease)
      return { version: bundle.version, ...(update ? { update: update.version } : {}), status: 'checked', source: 'npm' }
    }
    if (bundle.update === 'git' && typeof bundle.source === 'string') {
      const spec = bundle.source.replace(/^@[^@]+@/, '').replace(/^git\+/, '')
      const match = spec.match(/^(?:github:|(?:https?|ssh):\/\/(?:git@)?github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[#?].*)?$/i)
      if (!match) return { version: bundle.version, status: 'unsupported', source: 'git' }
      const installed = spec.match(/[&#](?:commit=)?([0-9a-f]{40})(?=$|[&#])/i)?.[1]
      if (!installed) return { version: bundle.version, status: 'unsupported', source: 'git' }
      try {
        const response = await fetch(`https://api.github.com/repos/${match[1]}/${match[2]}/compare/${installed}...HEAD`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-capability-manager' },
        })
        if (!response.ok) return { version: bundle.version, status: 'unavailable', source: 'git' }
        const comparison = await response.json()
        return formatGitHubComparison(bundle.version, installed, comparison)
      } catch {
        return { version: bundle.version, status: 'unavailable', source: 'git' }
      }
    }
    return { version: bundle.version, status: bundle.update ?? 'unsupported' }
  }

  async function route(request) {
    if (request.headers.get('x-dsh-capability-manager') !== '1' ||
        !request.headers.get('content-type')?.startsWith('application/json')) {
      return Response.json({ error: '无效的插件请求' }, { status: 403 })
    }
    try {
      const data = await request.text()
      if (data.length > 1_048_576) throw makeError('请求内容过长', 413)
      let body
      try { body = JSON.parse(data) } catch { throw makeError('无效的 JSON 请求') }
      if (!body || typeof body !== 'object') throw makeError('无效的请求数据')
      if (body.action === 'catalog-revision') return Response.json({ revision: toolRegistryRevision })
      if (body.action === 'state' || body.action === 'save') return Response.json(await state(body, body.action === 'save'))
      if (body.action === 'plugin-version') return Response.json(await pluginVersion())
      if (body.action === 'search') return Response.json({ results: await searchSkills(body.source, body.query) })
      if (body.action === 'import') {
        const workspace = body.target === 'workspace' && ctx.workspaceRegistry.get(body.workspaceId)
        if (body.target !== 'global' && !workspace) throw makeError('请先选定要导入的工作区')
        const destination = workspace ? join(workspace.path, '.dsh', 'skills') : join(home, 'skills')
        const imported = await importSkill(body.selection, destination, async skillName => {
          const all = await ctx.agentPresets.list()
          const contexts = workspace ? [workspace.path] : [undefined, ...ctx.workspaceRegistry.list().map(row => row.path)]
          for (const preset of all.filter(item => !item.broken)) {
            await usingPreset(ctx, preset.id, async scope => {
              for (const cwd of contexts) {
                const existing = await ctx.skills.list({ cwd, scope })
                if (existing.some(skill => skill.name === skillName)) throw makeError('DSH 已识别到同名技能', 409)
              }
            })
          }
        }, (skillName, publish) => store.registerImport(skillName, publish))
        return Response.json(imported)
      }
      throw makeError('未知的插件操作')
    } catch (error) {
      const status = error.status ?? (error.code === 'EEXIST' ? 409 : 500)
      if (status === 500) ctx.logger.warn(`Agent capability manager: ${String(error)}`)
      return Response.json({ error: error.message ?? String(error) }, { status })
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dsh-capability-manager', methods: ['POST'], requestBody: 'buffered', fetch: route,
  }), 'capability-manager.http')
}
