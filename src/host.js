import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, posix } from 'node:path'
import { estimateTextTokens, measureInitialRequest } from './measurement.js'
import { reservedTools, skillEnabled, toolEnabled } from './policy.js'
import { countRequestCapabilities, excludedRuntimeSection } from './accounting.js'
import { sourceForDefinition } from './tool-sources.js'
import { mcpServerOf } from './tool-names.js'

export function originOf(group) {
  return group === 'builtin' ? 'dsh' : group
}

function projected(definition) {
  const { name, description, parameters, deferLoading } = definition
  return { name, description, parameters, ...(deferLoading === true ? { deferLoading } : {}) }
}

export function groupForDefinition(definition) {
  if (mcpServerOf(definition.name)) return 'mcp'
  return 'unknown'
}

function isWindowsTool(name) {
  return name === 'windows_desktop' || mcpServerOf(name) === 'windows'
}

export function hasWindowsGate(api, definitions) {
  return definitions.some(tool => tool.name === 'windows_desktop') || !!api.get?.('windows_desktop')
}

export function canManageTool(definition, registration, windowsGate) {
  return !definition.deferLoading && !registration?.when && !(windowsGate && isWindowsTool(definition.name))
}

export function skillDirectory(skill) {
  const directory = skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path
    : skill.path && (skill.path.startsWith('/') ? posix.dirname(skill.path) : dirname(skill.path))
  return directory && isAbsolute(directory) ? directory : undefined
}

export function isWorkspaceSkill(skill) {
  return skill.source?.startsWith('project-') === true
}

export function isSkillLoader(tool) {
  const output = tool?.output?.schema
  return tool?.name === 'skill' && output?.required?.includes('provider') === true
    && output.required.includes('content') && output.properties?.resourceBase !== undefined
}

export function readDefinitions(api, scope) {
  // DSH 0.3 hosts expose getAll()/selectRoot(); dsh-tool-manager >= 1.7.0 also
  // installs compatibility definitions()/selectExecutor() on that new service
  // for its own 0.2.x projections. Their presence therefore no longer implies
  // a legacy host, so the new-surface pair wins whenever both exist.
  const native = typeof api.getAll === 'function' && typeof api.selectRoot === 'function'
  if (!native && typeof api.definitions === 'function') return [...api.definitions(scope)]
  const root = api.selectRoot(scope)
  return typeof root.bindings === 'function'
    ? [...root.bindings(scope), ...api.getAll(scope)]
    : [...api.getAll(scope)]
}

function yamlScalar(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && ((trimmed[0] === "'" && trimmed.at(-1) === "'")
      || (trimmed[0] === '"' && trimmed.at(-1) === '"'))) return trimmed.slice(1, -1)
  return trimmed
}

function excludedSkillsInPresetDocument(content) {
  if (typeof content !== 'string') return new Set()
  const lines = content.split(/\r?\n/)
  const starts = lines.map((line, index) => ({ line, index, indent: line.length - line.trimStart().length }))
    .filter(row => /^\s*-\s*id:\s*/.test(row.line))
  const rootIndent = Math.min(...starts.map(row => row.indent), Infinity)
  const excluded = new Set()
  for (let rowIndex = 0; rowIndex < starts.length; rowIndex += 1) {
    const start = starts[rowIndex]
    if (start.indent !== rootIndent) continue
    const end = starts.slice(rowIndex + 1).find(row => row.indent === rootIndent)?.index ?? lines.length
    const block = lines.slice(start.index, end)
    if (!block.some(line => /@deepseek-ai\/dsh-tool-skill/.test(line))
        && !/^\s*-\s*id:\s*tool-skill\s*$/.test(start.line)) continue
    for (let index = 0; index < block.length; index += 1) {
      const match = /^(\s*)excludedSkills:\s*(.*)$/.exec(block[index])
      if (!match) continue
      const indent = match[1].length
      const value = match[2].trim()
      if (value.startsWith('[') && value.endsWith(']')) {
        for (const name of value.slice(1, -1).split(',').map(yamlScalar).filter(Boolean)) excluded.add(name)
      } else if (value.length === 0) {
        for (let item = index + 1; item < block.length; item += 1) {
          const line = block[item]
          const itemMatch = /^(\s*)-\s+(.+?)\s*$/.exec(line)
          if (!itemMatch) {
            if (line.trim() && line.length - line.trimStart().length <= indent) break
            continue
          }
          if (itemMatch[1].length <= indent) break
          excluded.add(yamlScalar(itemMatch[2]))
        }
      }
    }
  }
  return excluded
}

async function excludedSkillsForPreset(ctx, presetId) {
  if (typeof ctx.agentPresets?.readDocument !== 'function' || typeof presetId !== 'string') return new Set()
  const document = await ctx.agentPresets.readDocument(presetId)
  return excludedSkillsInPresetDocument(typeof document === 'string' ? document : document?.content)
}

const stepFilterMark = Symbol.for('dsh-capability-manager.step-filter')

function methodOwner(value, name) {
  let owner = value
  while (owner !== null && owner !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(owner, name)) return owner
    owner = Object.getPrototypeOf(owner)
  }
}

function filteredStepToolSet(set, hidden) {
  if (!set || typeof set.view !== 'function' || typeof set.dispose !== 'function') return set
  return Object.freeze({
    dispose: () => set.dispose(),
    view(scope) {
      const original = set.view(scope)
      if (!original || typeof original[Symbol.iterator] !== 'function') return original
      return new Map([...original].filter(([name]) => !hidden.has(name)))
    },
  })
}

export function applyScopedToolVisibility(api, policyForScope) {
  // DSH 0.2.2 resolves one per-step tool set that drives native declarations,
  // PTC bindings, and execution lookup. Filter that shared set so scoped
  // registrations obey the same switch as inherited tools.
  const owner = methodOwner(api, 'resolve')
  const originalResolve = owner?.resolve
  if (typeof originalResolve === 'function') {
    if (originalResolve[stepFilterMark]) return () => {}
    const patched = async function (...args) {
      const set = await originalResolve.apply(this, args)
      const agent = args[0]?.agent
      const policy = policyForScope(agent)
      if (!policy?.disabledTools.length) return set
      const registry = this.view?.(agent)?.registrations
      const definitions = [...(set?.view(agent)?.values() ?? [])]
      const windowsGate = hasWindowsGate(this, definitions)
      const disabled = definitions.filter(tool => policy.disabledTools.includes(tool.name)
        && canManageTool(tool, registry?.get(tool.name), windowsGate)).map(tool => tool.name)
      return disabled?.length ? filteredStepToolSet(set, new Set(disabled)) : set
    }
    patched[stepFilterMark] = true
    owner.resolve = patched
    const restore = () => {
      if (owner.resolve === patched) owner.resolve = originalResolve
    }
    return restore
  }

  // Compatibility with Hosts whose tool API exposes a shared scope view.
  // `tools.restrict()` alone does not hide registrations owned by the Agent.
  if (typeof api.view !== 'function') return () => {}
  const original = api.view
  function view(scope) {
    const result = original.call(this, scope)
    const policy = policyForScope(scope)
    if (!policy?.disabledTools.length) return result
    const windowsGate = hasWindowsGate({}, [...result.visible.values()])
    const denied = [...result.visible.values()].filter(tool => policy.disabledTools.includes(tool.name)
      && canManageTool(tool, result.registrations.get(tool.name), windowsGate)).map(tool => tool.name)
    if (!denied?.length) return result
    for (const name of denied) {
      result.visible.delete(name)
      result.registrations.delete(name)
    }
    return result
  }
  api.view = view
  return () => {
    if (api.view === view) api.view = original
  }
}

export function applySkillCatalogVisibility(registry, policyForSnapshot) {
  const owner = methodOwner(registry, 'snapshot')
  const original = owner?.snapshot
  if (typeof original !== 'function') return () => {}
  async function snapshot(options) {
    const policy = policyForSnapshot(options)
    if (policy?.supportsSkills === false) return { skills: [], complete: true }
    const value = await original.call(this, options)
    return policy ? { ...value, skills: value.skills.filter(skill => skillEnabled(policy, skill.name)) } : value
  }
  owner.snapshot = snapshot
  return () => {
    if (owner.snapshot === snapshot) owner.snapshot = original
  }
}

const catalogRequest = { header: { reason: 'initial', startsSeries: true }, turn: 0, step: 0 }

export function textOf(section, variables) {
  return section.interpolate === false
    ? section.text
    : section.text.replace(/{{([a-z][a-z0-9_]*)}}/g, (_, key) => variables[key] ?? '')
}

function skillLine(skill) {
  const description = skill.description.replace(/\s+/g, ' ').trim()
  const short = description.length > 500 ? description.slice(0, 497) + '...' : description
  return '- `' + skill.name + '`: ' + short.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]) + '\n'
}

function initialSkillCatalog(lines) {
  return [
    '<system-reminder>',
    'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
    '',
    '<available_skills>',
    ...lines.map(line => line.trimEnd()),
    '</available_skills>',
    '',
    'If the user names a skill, or the task clearly matches a skill\'s description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill\'s instructions until it has been loaded.',
    'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
    '</system-reminder>',
  ].join('\n')
}

// RC1 includes Web tools in the preset layer but exposes them only to ready Agents.
// Read the layer's own inclusions without changing any live Agent's registry.
export const agentToolNames = ['web_fetch', 'web_search', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']

function routeTools(api, scope) {
  const layers = api.layers
  if (!layers?.chainLayers) return []
  const chain = layers.chainLayers(scope)
  return [layers.global, ...chain].flatMap(layer =>
    [...layer.includes.values()].flatMap(source => source.getAll().filter(tool =>
      agentToolNames.includes(tool.name) && (layer === layers.peek(scope) || chain.every(item => item.admits(tool.name))))))
}

const probeCache = new Map()

/**
 * rc.2 registers tools like the graduated CUA executor on each real Agent after
 * `agent/created`. Lease scopes never observe those registrations, so probe one
 * transient Agent with the same composition and return the extra definitions.
 */
async function probeAgentDefaults(ctx, api, defaults, presetId, cwd, model) {
  if (typeof ctx.agents?.create !== 'function' || !presetId) return []
  const signature = [presetId, cwd, model?.provider, model?.model,
    defaults.map(tool => tool.name).join('\u0000')].join('\u0000')
  const cached = probeCache.get(presetId)
  if (cached?.signature === signature) return cached.extras
  const extras = []
  try {
    const handle = await ctx.agents.create({
      sessionId: `dcm-preview-${randomUUID()}`,
      meta: { cwd, agentPreset: presetId },
      ...(model?.provider ? { agentOptions: { provider: model.provider, model: model.model } } : {}),
      setup: async scope => { await ctx.agentPresets.mount(scope, presetId) },
    })
    try {
      const known = new Set(defaults.map(tool => tool.name))
      const web = ctx.get?.('web')
      for (const tool of [...readDefinitions(api, handle.agent), ...routeTools(api, handle.agent)]) {
        if (known.has(tool.name) || extras.some(row => row.name === tool.name)) continue
        if (agentToolNames.includes(tool.name)) {
          // Route tools stay subject to the provider readiness gate, exactly
          // like the lease-side routeTools handling.
          try {
            const ready = tool.name.startsWith('team_task_') ? ctx.get?.('agentTeams')?.defaultEnabled
              : tool.name === 'web_fetch' ? web?.fetchReady(model?.provider) : web?.searchReady(model?.provider)
            if (!await ready) continue
          } catch (error) {
            ctx.logger.warn(`Cannot check ${tool.name} readiness: ${String(error)}`)
            continue
          }
        }
        extras.push(tool)
      }
    } finally {
      await handle.dispose().catch(() => {})
    }
  } catch (error) {
    ctx.logger.warn(`Preview probe for ${presetId} failed: ${String(error)}`)
  }
  probeCache.set(presetId, { signature, extras })
  return extras
}

export async function inspectPreset(ctx, scope, cwd, model, windowsSettings, presetId) {
  const api = ctx.tools
  // Mirror readDefinitions(): dsh-tool-manager >= 1.7.0 installs 0.2.x
  // compatibility methods (definitions/selectExecutor) onto the DSH 0.3
  // service, so detecting them alone would misroute the preview into the
  // executor path and drop every PTC SDK section from the budget.
  const legacy = typeof api.definitions === 'function'
    && !(typeof api.getAll === 'function' && typeof api.selectRoot === 'function')
  const defaults = readDefinitions(api, scope)
  if (!legacy) {
    const web = ctx.get?.('web')
    for (const tool of routeTools(api, scope)) {
      if (defaults.some(item => item.name === tool.name)) continue
      try {
        const ready = tool.name.startsWith('team_task_') ? ctx.get?.('agentTeams')?.defaultEnabled
          : tool.name === 'web_fetch' ? web?.fetchReady(model?.provider) : web?.searchReady(model?.provider)
        if (await ready) defaults.push(tool)
      } catch (error) {
        ctx.logger.warn(`Cannot check ${tool.name} readiness: ${String(error)}`)
      }
    }
  }
  const extras = await probeAgentDefaults(ctx, api, defaults, presetId, cwd, model)
  defaults.push(...extras)
  const dynamicNames = new Set(extras.map(tool => tool.name))
  const registrations = api.view?.(scope)?.registrations
  const windowsGate = hasWindowsGate(api, defaults)
  const conditionalNames = new Set()
  const excludedNames = new Set()
  const known = fields => new Proxy(Object.freeze(fields), {
    get(target, key) {
      if (Object.hasOwn(target, key)) return target[key]
      throw new Error('Condition requires live Agent state')
    },
  })
  const activation = {
    agent: known({ session: known({ header: known({ cwd, agentPreset: presetId }), requestHeader: () => undefined }) }),
    modelSelection: model,
    signal: new AbortController().signal,
  }
  // rc.5 persists the Team service's default on fresh root Agent startup.
  const teamDefault = ctx.get?.('agentTeams')?.defaultEnabled
  for (const tool of defaults) {
    const registration = registrations?.get(tool.name)
    if (!registration?.when) continue
    // DSH predicates may read the captured model without requiring an Agent.
    // Agent-dependent or failed checks remain unresolved in a budget.
    try {
      if (!await registration.when(activation)) excludedNames.add(tool.name)
    } catch {
      if (typeof teamDefault === 'boolean' && /^team_task_(create|get|list|update)$/.test(tool.name)) {
        if (!teamDefault) excludedNames.add(tool.name)
      } else if (tool.name === 'exit_plan_mode' && tool.description?.startsWith('Use only in plan mode.')) {
        // A fresh session has neither pending plan activation nor a plan event.
        excludedNames.add(tool.name)
      } else conditionalNames.add(tool.name)
    }
  }
  const editableNames = new Set(defaults.filter(tool => !dynamicNames.has(tool.name)
    && canManageTool(tool, registrations?.get(tool.name), windowsGate)).map(tool => tool.name))
  const windowsReasons = new Map()
  const onDemandNames = new Set()
  const requestableNames = new Set(defaults.filter(tool => {
    if (conditionalNames.has(tool.name) || excludedNames.has(tool.name)) return false
    if (!windowsGate || !isWindowsTool(tool.name)) return true
    // dsh-windows-mcp 0.2.18 applies this restriction as each Agent is created.
    if (windowsSettings?.defaultGrant !== true) {
      windowsReasons.set(tool.name, '新会话默认未获 Windows 控制授权')
      return false
    }
    const lazy = windowsSettings.lazyTools !== false
    const gateway = tool.name === 'windows_desktop'
    if (lazy && !gateway) onDemandNames.add(tool.name)
    windowsReasons.set(tool.name, lazy
      ? gateway ? '这是 Windows 工具按需暴露的入口' : '通过 windows_desktop 按需提供'
      : gateway ? 'Windows 工具直接暴露，无需按需入口' : '已获默认授权，Windows 工具直接暴露给模型')
    return gateway === lazy
  }).map(tool => tool.name))
  const root = legacy ? api.selectExecutor(scope) : api.selectRoot(scope)
  const ptcSection = root.sections?.find(section => section.name === 'tools:sdk')
  const ptc = !!ptcSection || typeof root.renderSdk === 'function'
  const runCode = ptc ? (legacy ? root.describe(defaults).schemas : api.getAll(scope).map(projected))
    .find(tool => tool.name === 'run_code') : undefined
  const supportsSkills = defaults.some(isSkillLoader)
  const skills = await ctx.skills.list({ scope, cwd })
  const excludedSkillNames = await excludedSkillsForPreset(ctx, presetId)
  const projectNames = new Set(skills.filter(isWorkspaceSkill).map(skill => skill.name))
  const overridden = projectNames.size
    ? (await ctx.skills.list({ scope })).filter(skill => !isWorkspaceSkill(skill) && projectNames.has(skill.name))
    : []
  return { overridden, onDemandNames, legacy, defaults, requestableNames, editableNames, conditionalNames, windowsReasons, ptc, ptcSection, runCode, skills, excludedSkillNames, supportsSkills, scope, model }
}

export async function preview(ctx, facts, policy, _globalDefinitions, declarations, sources) {
  const { legacy, defaults, requestableNames = new Set(defaults.map(tool => tool.name)), editableNames = requestableNames, conditionalNames, ptcSection, ptc, runCode, skills, excludedSkillNames = new Set(), supportsSkills, scope, model } = facts
  const managerHidden = facts.toolManagerPolicy?.hiddenNames ?? new Set()
  const nativeNames = new Set([...requestableNames].filter(name => !managerHidden.has(name)))
  // 0.2.19 probes only view/definitions/schemas. On RC1 its execution guard
  // still applies, but its declaration mask is never installed.
  const unmaskedWindows = !legacy && sources?.get('windows_desktop')?.version === '0.2.19'
  if (unmaskedWindows) {
    for (const { name } of defaults) if (isWindowsTool(name) && !managerHidden.has(name)) nativeNames.add(name)
  }
  const effectiveConditionalNames = new Set([...(conditionalNames ?? []), ...(facts.toolManagerPolicy?.conditionalNames ?? [])])
  const definitions = defaults
  const defaultByName = new Map(definitions.map(tool => [tool.name, tool]))
  const fixed = name => reservedTools.has(name)
  const selected = new Map(definitions.filter(tool => nativeNames.has(tool.name)
    && !effectiveConditionalNames.has(tool.name)
    && (fixed(tool.name) || !editableNames.has(tool.name) || toolEnabled(policy, tool.name, true))).map(tool => [tool.name, tool]))
  const exposed = [...selected.values()]
  const map = new Map(exposed.map(tool => [tool.name, tool]))
  const legacySet = { view: key => key === scope ? map : new Map() }
  const transport = defaultByName.get('run_code')
  const step = { agent: scope, declarations: ptc ? [transport] : exposed, declares: tool => tool === transport || map.get(tool.name) === tool }
  const assembly = await ctx.systemPrompt.assemble({
    scope, modelSelection: model,
    ...(legacy ? { toolSet: legacySet } : { toolStep: step }),
  })
  const tools = new Map()
  const groups = new Map()
  for (const tool of definitions) {
    if (tools.has(tool.name)) continue
    const sourceInfo = sourceForDefinition(sources, tool)
    const group = sourceInfo.group
    groups.set(tool.name, group)
    const inPreset = defaultByName.has(tool.name)
    const available = inPreset && editableNames.has(tool.name) && !managerHidden.has(tool.name)
    const conditional = effectiveConditionalNames.has(tool.name)
    const managed = facts.toolManagerPolicy?.details?.get(tool.name)
    const requestable = conditional ? undefined : selected.has(tool.name)
    tools.set(tool.name, {
      name: tool.name, description: tool.description, group, provider: sourceInfo.provider, source: sourceInfo.provider,
      sourceEvidence: sourceInfo.evidence, loaded: inPreset, requestable,
      requestState: conditional ? 'conditional' : requestable ? 'included' : 'excluded',
      available, conditional, defaultEnabled: inPreset && nativeNames.has(tool.name) && !conditional, enabled: selected.has(tool.name), fixed: available && fixed(tool.name),
      onDemand: !conditional && !(unmaskedWindows && isWindowsTool(tool.name)) && (managed?.onDemand ?? facts.onDemandNames?.has(tool.name)),
      reason: conditional ? (facts.toolManagerPolicy?.conditionalNames?.has(tool.name)
        ? '无法确认工具管理插件的策略' : '需要实时会话条件才能判断')
        : unmaskedWindows && isWindowsTool(tool.name) ? 'Windows MCP 0.2.19 在 RC1 中声明此工具，执行仍受授权限制'
        : managed?.reason ?? facts.windowsReasons?.get(tool.name) ?? (available ? undefined : inPreset
        ? '受 DSH 门控或延迟暴露影响，无法保证开关与请求声明一致'
        : '当前预设无法单独挂载此工具'),
      tokens: estimateTextTokens(JSON.stringify(projected(tool))) + 4,
    })
  }
  if (runCode && !tools.has(runCode.name)) {
    const sourceInfo = sourceForDefinition(sources, runCode)
    tools.set(runCode.name, {
      ...runCode, group: sourceInfo.group, provider: sourceInfo.provider, source: sourceInfo.provider,
      sourceEvidence: sourceInfo.evidence, loaded: true, requestable: true,
      available: true, defaultEnabled: true, enabled: true, fixed: true,
      tokens: estimateTextTokens(JSON.stringify(runCode)) + 4,
    })
    groups.set(runCode.name, sourceInfo.group)
  }
  for (const row of tools.values()) {
    if (ptc && row.name !== 'run_code' && ptcSection) {
      const tool = defaultByName.get(row.name)
      if (tool) {
        const fragments = declarations(ptcSection.text([tool]), groups)
        row.tokens = estimateTextTokens(fragments.map(part => part.text).join(''))
      }
    }
  }
  const systemParts = []
  let sdkText
  for (const section of assembly.sections) {
    const text = textOf(section, assembly.variables)
    if (section.name === 'tools:sdk') {
      const root = !legacy && ctx.tools.selectRoot(scope)
      // RC1 pins bindings by step identity, independently of step.declares().
      // Render with a private receiver so concurrent drafts cannot affect execution.
      sdkText = root?.renderSdk ? root.renderSdk.call(Object.create(root, {
        bindings: { value: () => exposed.filter(tool => tool !== transport) },
      }), step) : text
    }
    else systemParts.push({ kind: section.name.startsWith('tool') ? 'tool-prompt' : 'base-system', text })
  }
  const contexts = assembly.contexts.filter(section => !excludedRuntimeSection(section.name))
    .map(section => textOf(section, assembly.variables)).filter(Boolean)
  if (contexts.length) systemParts.push({ kind: 'automatic',
    text: `<system-reminder>\nThe following information describes your current session:\n\n${contexts.join('\n\n')}\n</system-reminder>`,
  })
  const fragments = sdkText ? declarations(sdkText, groups) : []
  const sdkTools = [...new Set(fragments.map(fragment => fragment.name))]
  const schemas = ptc ? (runCode ? [runCode] : []) : assembly.tools
  const skillInRequest = isSkillLoader(selected.get('skill'))
    && (ptc ? sdkTools.includes('skill') : schemas.some(schema => schema.name === 'skill'))
  const skillRows = [...skills, ...(facts.overridden ?? [])].map((skill, index) => {
    const shadowed = index >= skills.length
    const workspace = isWorkspaceSkill(skill)
    const modelInvocable = skill.invocation?.modelInvocable !== false
    const presetExcluded = excludedSkillNames.has(skill.name)
    const available = modelInvocable && skillInRequest && !presetExcluded
    const reason = available ? undefined : !modelInvocable
      ? (skill.invocation?.userInvocable ? '此技能仅支持手动调用' : '此技能不支持模型调用')
      : presetExcluded ? '当前预设已排除该技能'
      : supportsSkills ? '当前首请求不包含 skill 能力' : '当前预设不支持模型侧技能调用'
    const line = available ? skillLine(skill) : ''
    return {
      name: skill.name, description: skill.description, group: workspace ? 'workspace' : 'global',
      source: skill.source, workspace, available, shadowed,
      directory: skillDirectory(skill),
      reason: shadowed ? '当前工作区同名技能优先，共享启用开关' : reason,
      defaultEnabled: available && !policy.importedSkills.includes(skill.name), enabled: available && skillEnabled(policy, skill.name),
      tokens: line && !shadowed ? estimateTextTokens(line) : 0, line,
    }
  })
  const visibleSkills = skillRows.filter(skill => !skill.shadowed && skill.enabled)
  if (visibleSkills.length) systemParts.push({ kind: 'skill-catalog', text: initialSkillCatalog(visibleSkills.map(skill => skill.line)) })
  const measured = measureInitialRequest({
    request: catalogRequest, promptParts: systemParts,
    tools: [
      ...schemas.map(schema => ({ name: schema.name, source: originOf(groups.get(schema.name) ?? 'unknown'),
        mode: schema.name === 'run_code' ? 'run-code' : 'native', schema })),
      ...sdkTools.map(name => ({ name, source: originOf(groups.get(name) ?? 'unknown'), mode: 'ptc' })),
    ],
    ...(sdkText ? { ptcSdk: { text: sdkText, declarations: fragments } } : {}),
  })
  measured.prompt.workspaceSkillCatalogTokens = estimateTextTokens(visibleSkills.filter(skill => skill.workspace)
    .map(skill => skill.line.trimEnd()).join('\n'))
  for (const row of measured.toolRows) if (tools.has(row.name)) tools.get(row.name).tokens = row.tokens
  const { count, categoryCounts } = countRequestCapabilities(measured.toolRows, visibleSkills.length)
  return {
    measured, tools: [...tools.values()], groups,
    skills: skillRows.map(({ line, workspace, ...row }) => row), supportsSkills,
    skillNames: visibleSkills.map(skill => skill.name),
    count, categoryCounts,
  }
}
