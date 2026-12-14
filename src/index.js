import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import manifest from '../package.json' with { type: 'json' }
import { openPolicyStore, skillEnabled, toolEnabled } from './policy.js'
import { agentToolNames, applyScopedToolVisibility, applySkillCatalogVisibility, canManageTool, hasWindowsGate, inspectPreset, isSkillLoader, isWorkspaceSkill, preview, readDefinitions, skillDirectory, textOf } from './host.js'
import { quoteMonthly } from './pricing.js'
import { formatBudget, readInitial, sdkDeclarations } from './accounting.js'
import { importSkill, searchSkills } from './discovery.js'
import { formatGitHubComparison } from './plugin-update.js'
import { resolveToolSources, sourceForDefinition } from './tool-sources.js'
import { activeManager, resolveToolManagerPolicy } from './tool-manager-policy.js'
import { activeModuleEntries } from './active-modules.js'
import { budgetSnapshots } from './budget-snapshots.js'
import { showFolder } from './focus-folder.js'

export const name = 'dsh-capability-manager'
export const inject = ['connection', 'loader', 'agentPresets', 'agents', 'workspaceRegistry', 'skills', 'tools', 'systemPrompt', 'agentDefaultModel', 'llm', 'pluginManager', 'workingDirectory']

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
  const profileDir = ctx.get?.('profileContext')?.dir
  const snapshots = budgetSnapshots(profileDir && join(profileDir, 'capability-manager-budget-snapshots'),
    error => ctx.logger.debug(`预算快照: ${String(error)}`))
  const store = await openPolicyStore(join(home, 'dsh-capability-manager.json'))
  const policies = new WeakMap()
  const assembledSkills = new WeakMap()
  const catalogStep = new AsyncLocalStorage()
  const pendingAssembly = new WeakMap()
  const firstRequestAssembly = new WeakMap()
  const collected = new WeakSet()
  const recording = new Map()
  const recordsDir = join(home, 'capability-manager-first-requests')
  const indexDir = join(home, 'capability-manager-tool-sources')
  const inventoryByPreset = new Map()
  let packageScans = new Map()
  const settingRestrictions = new WeakMap()
  const removedOnDispose = new Set()
  let toolRegistryRevision = 0
  const restoreSkillCatalog = applySkillCatalogVisibility(ctx.skills, options => {
    const step = catalogStep.getStore()
    return step && step.agent === options?.scope && step.signal === options.signal ? step.policy : undefined
  })
  const removeSkillGuard = ctx.tools.guard?.(execution => {
    if (!execution.agent || execution.name !== 'skill' || typeof execution.arguments?.name !== 'string') return
    const definition = execution.definition ?? ctx.tools.executable?.('skill', execution.agent, execution.toolSet)
    if (!isSkillLoader(definition)) return
    const policy = policies.get(execution.agent)
    if (policy && !skillEnabled(policy, execution.arguments.name)) return '此技能的模型调用已关闭'
  })
  const restoreToolView = applyScopedToolVisibility(ctx.tools, scope => policies.get(scope))
  ctx.effect(() => () => {
    restoreSkillCatalog()
    removeSkillGuard?.()
    restoreToolView()
    for (const dispose of removedOnDispose) dispose()
  }, 'capability-manager.runtime')
  function invalidateInventory(resetScans = false) {
    toolRegistryRevision++
    inventoryByPreset.clear()
    if (resetScans) packageScans = new Map()
  }
  ctx.on('skills/change', () => { toolRegistryRevision++ })
  ctx.on('tools/change', () => invalidateInventory(true))
  ctx.on('plugin-manager/changed', () => invalidateInventory(true))

  function buildInventory(presetId, scope, definitions, ptc, force) {
    const scans = packageScans
    return activeModuleEntries(ctx, scope, presetId).then(async entries => {
      const [sources, manager] = await Promise.all([
        resolveToolSources(ctx, scope, definitions, { entries, indexDir, scans, force, ptc }),
        activeManager(ctx, scope, entries),
      ])
      return { sources, manager }
    })
  }

  function presetInventory(presetId, scope, { defaults, ptc }, force) {
    const current = inventoryByPreset.get(presetId)
    if (current?.scope === scope && current.ptc === ptc && current.definitions.length === defaults.length
      && defaults.every((definition, index) => definition === current.definitions[index])) return current.value
    const value = buildInventory(presetId, scope, defaults, ptc, force)
    const entry = { scope, ptc, definitions: defaults, value }
    inventoryByPreset.set(presetId, entry)
    void value.catch(() => {
      if (inventoryByPreset.get(presetId) === entry) inventoryByPreset.delete(presetId)
    })
    return value
  }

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
    // RC1 accepts deny entries before the Web provider finishes its readiness check.
    if (!view && ctx.tools.selectRoot) {
      for (const name of agentToolNames) {
        if (policy.disabledTools.includes(name) && !deny.includes(name)) deny.push(name)
      }
    }
    if (deny.length) {
      const releaseMask = agent.ctx.tools.restrict({ deny })
      const dispose = () => {
        removedOnDispose.delete(dispose)
        releaseMask()
      }
      removedOnDispose.add(dispose)
      settingRestrictions.set(agent, dispose)
    }
    policies.set(agent, policy)
  }

  ctx.on('agent/created', ({ agent, source }) => {
    const blankResume = source === 'resume' && !agent.session.header.isSeeded && !agent.session.requestHeader()
    if (source === 'startup' || source === 'clear' || blankResume) bind(agent)
  })
  ctx.on('agent-preset/selected', id => {
    const agent = ctx.agents.get(id)
    if (agent) bind(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = agent && settingRestrictions.get(agent)
    if (dispose) dispose()
  })
  ctx.on('system-prompt/assemble', async (_presentation, { scope, signal, toolSet, toolStep }, next) => {
    const trackRequest = scope && signal && policies.has(scope) && !collected.has(scope)
      && !firstRequestAssembly.has(scope) && !scope.session?.requestHeader?.()
    const presetId = trackRequest ? ctx.agentPresets.composedPreset(scope.ctx) : undefined
    const root = scope && ctx.tools.selectRoot?.(scope)
    const ptcBindings = toolStep && typeof root?.bindings === 'function' ? root.bindings(scope, toolStep) : []
    const definitions = trackRequest && (toolSet?.view(scope).values()
      ?? [...new Map([...readDefinitions(ctx.tools, scope).filter(tool => toolStep?.declares(tool)), ...ptcBindings]
        .map(tool => [tool.name, tool])).values()])
    const result = await next()
    if (scope && signal && policies.has(scope)) {
      const skill = toolSet?.view(scope).get('skill') ?? ctx.tools.get?.('skill', scope)
        ?? ptcBindings.find(tool => tool.name === 'skill')
      const supportsSkills = skill === undefined ? undefined : toolSet ? isSkillLoader(skill)
        : toolStep && isSkillLoader(skill) && (toolStep.declares(skill) || ptcBindings.some(tool => tool === skill))
      if (supportsSkills !== undefined) assembledSkills.set(scope, { signal, supportsSkills })
    }
    if (trackRequest) {
      const ptc = result.tools?.some(tool => tool.name === 'run_code')
      const sources = resolveToolSources(ctx, scope.ctx ?? scope, [...definitions], { indexDir, scans: packageScans, ptc })
      const sections = result.sections.map(section => ({
        name: section.name, text: textOf(section, result.variables),
      })).filter(section => section.text)
      pendingAssembly.set(scope, { presetId, sections, sources: sources.catch(error => {
        ctx.logger.warn(`Agent capability sources: ${String(error)}`)
        return new Map()
      }) })
    }
    return result
  })
  // The host's catalog snapshot and manual skill body lookup share this waterfall.
  // Limit filtering to the step's snapshot; the model's tool body is guarded separately.
  ctx.on('agent/pre-step', ({ agent, signal }, next) => {
    const policy = policies.get(agent)
    if (!policy) return next()
    const assembly = assembledSkills.get(agent)
    const supportsSkills = assembly?.signal === signal ? assembly?.supportsSkills : undefined
    return catalogStep.run({ agent, signal, policy: { ...policy, supportsSkills } }, next)
  }, { prepend: true })
  const recordPath = id => typeof id === 'string' && /^session-[a-z0-9-]{8,120}$/i.test(id)
    ? join(recordsDir, `${id}.json`) : undefined

  ctx.on('session/event', (session, event) => {
    if (!['request/header', 'assistant/message'].includes(event.type) || session.header.isSeeded || !recordPath(session.id)) return
    const agent = ctx.agents.get(session.id)
    if (!agent || !policies.has(agent) || collected.has(agent) || recording.has(session.id)) return
    if (event.type === 'request/header') {
      const assembly = pendingAssembly.get(agent)
      if (event.data?.reason === 'initial' && assembly && !firstRequestAssembly.has(agent)) {
        firstRequestAssembly.set(agent, assembly)
        pendingAssembly.delete(agent)
      }
      return
    }
    if (!firstRequestAssembly.has(agent)) return
    const task = recordFirstRequest(agent, session)
    recording.set(session.id, task)
    void task.catch(error => ctx.logger.warn(`Agent capability record: ${String(error)}`))
      .finally(() => recording.delete(session.id))
  })

  async function recordFirstRequest(agent, session) {
    const assembly = firstRequestAssembly.get(agent)
    const sections = assembly?.sections
    const sources = await assembly?.sources ?? new Map()
    const groups = new Map([...sources].map(([name, source]) => [name, source.group]))
    const workspace = ctx.workspaceRegistry.list().find(row => row.sessionIds.includes(session.id))
    const workspaceSkillNames = new Set((await ctx.skills.list({ scope: agent, cwd: session.header.cwd }))
      .filter(isWorkspaceSkill).map(skill => skill.name))
    const measured = readInitial(session.ownEvents(), {
      presetId: assembly?.presetId ?? session.header.agentPreset,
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
      budget: { ...formatBudget(measured, measured.count),
        toolRows: measured.measured.toolRows.map(row => ({ ...row, ...sourceForDefinition(sources, row) })),
        toolNames: measured.measured.toolRows.map(tool => tool.name), skillNames: measured.skillNames },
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
    firstRequestAssembly.delete(agent)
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

  async function reviewRecord(sessionId, workspaceId, workspaces = ctx.workspaceRegistry.list()) {
    const owner = workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    return (owner?.id ?? '') === (workspaceId ?? '') ? getRecord(sessionId) : undefined
  }

  async function state(body, save = false) {
    if (body.refresh === true) invalidateInventory(true)
    const all = await ctx.agentPresets.list()
    const presets = all.map(preset => ({
      id: preset.id, name: preset.name ?? presetNames[preset.id] ?? preset.id,
      available: !preset.broken, reason: preset.broken,
    }))
    const allWorkspaces = ctx.workspaceRegistry.list()
    const workspaces = allWorkspaces.map(workspace => ({ id: workspace.id, name: workspace.title }))
    const workspaceId = body.workspaceId ?? ''
    const workspace = allWorkspaces.find(row => row.id === workspaceId)
    if (workspaceId && !workspace) throw makeError('所选工作区不存在')
    const presetId = body.presetId || ctx.agentPresets.defaultId || presets.find(preset => preset.available)?.id || ''
    const preset = presets.find(row => row.id === presetId)
    if (body.presetId && !preset) throw makeError('所选 Agent 预设不存在')
    const policy = store.get(presetId)
    const actual = reviewRecord(body.sessionId, workspaceId, allWorkspaces)
    const shell = { presets, presetId, workspaces, workspaceId, policy, toolRegistryRevision, windowsFolders: process.platform === 'win32' }
    if (!preset?.available) {
      if (save) throw makeError(preset?.reason ?? '当前没有可用的 Agent 预设')
      return { ...shell, actual: await actual, tools: [], skills: [], budget: null, savedBudget: null,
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
      const cwd = workspace?.path ?? (ctx.get?.('sessionController') ? process.cwd() : ctx.workingDirectory?.defaultDirectory)
      const facts = await inspectPreset(ctx, scope, cwd, model, windowsSettings, presetId)
      const inventory = await presetInventory(presetId, scope, facts, body.refresh === true)
      const managerPolicy = await resolveToolManagerPolicy(ctx, scope, presetId, facts.defaults, home, inventory)
      facts.toolManagerPolicy = managerPolicy
      const { sources } = inventory
      const buildPreview = previewPolicy => preview(ctx, facts, previewPolicy, [], sdkDeclarations, sources)
      const baseline = await buildPreview(policy)
      let draft = policy
      let current = baseline
      if (body.draft) {
        const toolDraft = validatedPolicy(body.draft, policy, baseline.tools, [])
        const skillRows = toolEnabled(toolDraft, 'skill', true) !== toolEnabled(policy, 'skill', true)
          ? (await buildPreview(toolDraft)).skills : baseline.skills
        draft = validatedPolicy(body.draft, policy, baseline.tools, skillRows)
        current = await buildPreview(draft)
      }
      if (save && !body.draft) throw makeError('缺少待保存的预设开关')
      if (save) {
        await store.save(presetId, draft)
        toolRegistryRevision++
      }
      const budget = previewBudget(current)
      const savedBudget = save ? budget : previewBudget(baseline)
      let pricing
      try {
        const present = !!model && ctx.llm.listProviders().some(provider => provider.id === model.provider)
        pricing = pricingError ? { status: '无法读取默认模型' } : quoteMonthly(model, budget.capability - savedBudget.capability, budget.total, present)
      } catch {
        pricing = { status: '无法读取默认模型' }
      }

      return { ...shell, actual: await actual, policy: save ? store.get(presetId) : policy, tools: current.tools, skills: current.skills,
        supportsSkills: current.supportsSkills,
        budget, savedBudget, pricing }
    })
  }

  function previewBudget(result) {
    const budget = formatBudget({ ...result.measured, categoryCounts: result.categoryCounts }, result.count)
    const unresolvedCategories = new Set()
    for (const tool of result.tools) {
      if (!tool.conditional) continue
      unresolvedCategories.add(tool.group === 'mcp' ? 'mcp' : 'tool')
      if (tool.name === 'skill') unresolvedCategories.add('skill')
    }
    return { ...budget, unresolvedCategories: [...unresolvedCategories],
      toolRows: result.measured.toolRows.map(row => {
        const { group, provider, sourceEvidence: evidence } = result.tools.find(tool => tool.name === row.name) ?? {}
        return { ...row, group, provider, evidence }
      }),
      toolNames: result.measured.toolRows.map(tool => tool.name), skillNames: result.skillNames }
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
      if (body.action === 'show-folder' && process.platform === 'win32') {
        const workspace = body.workspaceId && ctx.workspaceRegistry.get(body.workspaceId)
        if (body.workspaceId && !workspace) throw makeError('工作区不存在')
        const directory = await usingPreset(ctx, body.presetId, async scope => {
          const cwd = body.group === 'workspace' ? workspace?.path ?? process.cwd() : undefined
          const skills = await ctx.skills.list({ scope, cwd })
          const skill = skills.find(item => item.name === body.name && isWorkspaceSkill(item) === (body.group === 'workspace'))
          return skill && skillDirectory(skill)
        })
        if (!directory || directory !== body.directory) throw makeError('技能目录已变化，请刷新')
        return Response.json(await showFolder(directory, ctx.get?.('sessionController'), request.signal))
      }
      if (body.action === 'actual') return Response.json({ actual: await reviewRecord(body.sessionId, body.workspaceId) })
      if (body.action === 'snapshot') {
        const presetId = body.presetId || ctx.agentPresets.defaultId
        const workspaceId = body.workspaceId ?? ''
        const workspaceExists = workspaceId === '' || ctx.workspaceRegistry.list().some(row => row.id === workspaceId)
        return Response.json({ snapshot: workspaceExists && typeof presetId === 'string' && typeof workspaceId === 'string'
          ? await snapshots.read(presetId, workspaceId) : null })
      }
      if (body.action === 'state' || body.action === 'save') {
        const saving = body.action === 'save'
        const result = await state(body, saving)
        if ((saving || !body.draft) && JSON.stringify(result.policy) === JSON.stringify(store.get(result.presetId))) {
          await snapshots.write(result)
        }
        return Response.json(result)
      }
      if (body.action === 'plugin-version') return Response.json(await pluginVersion())
      if (body.action === 'search') return Response.json({ results: await searchSkills(body.source, body.query) })
      if (body.action === 'import') {
        const workspace = body.target === 'workspace' && ctx.workspaceRegistry.get(body.workspaceId)
        if (body.target !== 'global' && !workspace) throw makeError('请先选定要导入的工作区')
        const destination = workspace ? join(workspace.path, '.dsh', 'skills') : join(home, 'skills')
        let existingName = false
        const imported = await importSkill(body.selection, destination, async skillName => {
          const all = await ctx.agentPresets.list()
          const contexts = workspace ? [workspace.path] : [undefined, ...ctx.workspaceRegistry.list().map(row => row.path)]
          for (const preset of all.filter(item => !item.broken)) {
            await usingPreset(ctx, preset.id, async scope => {
              for (const cwd of contexts) {
                const existing = await ctx.skills.list({ cwd, scope })
                const match = existing.find(skill => skill.name === skillName)
                if (!match) continue
                existingName = true
                if (isWorkspaceSkill(match) === !!workspace) {
                  throw makeError(`${workspace ? '当前工作区' : '全局技能'}中已存在 ${skillName}`, 409)
                }
              }
            })
          }
        }, (skillName, publish) => existingName ? publish() : store.registerImport(skillName, publish))
        toolRegistryRevision++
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
