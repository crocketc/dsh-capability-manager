import { estimateTextTokens, measureInitialRequest } from './measurement.js'
import { reservedTools, skillEnabled, toolEnabled } from './policy.js'
import { countRequestCapabilities, excludedRuntimeSection } from './accounting.js'
import { sourceForDefinition } from './tool-sources.js'

export function originOf(group) {
  return group === 'builtin' ? 'dsh' : group
}

function projected(definition) {
  const { name, description, parameters, deferLoading } = definition
  return { name, description, parameters, ...(deferLoading === true ? { deferLoading } : {}) }
}

function mcpServerOf(name) {
  if (typeof name !== 'string') return undefined
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match?.[1]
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

export function isWorkspaceSkill(skill) {
  return skill.source?.startsWith('project-') === true
}

export function readDefinitions(api, scope) {
  if (typeof api.definitions === 'function') return [...api.definitions(scope)]
  const root = api.selectRoot(scope)
  return typeof root.bindings === 'function'
    ? [...root.bindings(scope), ...api.getAll(scope)]
    : [...api.getAll(scope)]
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
    // Preserve earlier DSH and tool-manager filters while bypassing only this
    // plugin's capability-policy projection for a virtual budget draft.
    restore.resolve = args => originalResolve.apply(api, [args])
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

export function applySkillVisibility(registry, policyForScope) {
  const originals = Object.fromEntries(['get', 'list', 'snapshot'].map(name => [name, registry[name]]))
  const replacements = {
    get: async function (name, options) {
      const policy = policyForScope(options?.scope)
      if (policy && !skillEnabled(policy, name)) return undefined
      return originals.get.call(this, name, options)
    },
    list: async function (options) {
      const policy = policyForScope(options?.scope)
      const value = await originals.list.call(this, options)
      return policy ? value.filter(skill => skillEnabled(policy, skill.name)) : value
    },
    snapshot: async function (options) {
      const policy = policyForScope(options?.scope)
      const value = await originals.snapshot.call(this, options)
      return policy ? { ...value, skills: value.skills.filter(skill => skillEnabled(policy, skill.name)) } : value
    },
  }
  for (const name of Object.keys(replacements)) registry[name] = replacements[name]
  return () => {
    for (const name of Object.keys(replacements)) {
      if (registry[name] === replacements[name]) registry[name] = originals[name]
    }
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

export async function inspectPreset(ctx, scope, cwd, model, windowsSettings) {
  const api = ctx.tools
  const legacy = typeof api.definitions === 'function'
  const defaults = readDefinitions(api, scope)
  const registrations = api.view?.(scope)?.registrations
  const windowsGate = hasWindowsGate(api, defaults)
  const conditionalNames = new Set(defaults.filter(tool => registrations?.get(tool.name)?.when).map(tool => tool.name))
  const editableNames = new Set(defaults.filter(tool => canManageTool(tool, registrations?.get(tool.name), windowsGate)).map(tool => tool.name))
  const requestableNames = new Set(defaults.filter(tool => {
    if (conditionalNames.has(tool.name)) return false
    if (!windowsGate || !isWindowsTool(tool.name)) return true
    // dsh-windows-mcp 0.2.18 applies this restriction as each Agent is created.
    return windowsSettings?.defaultGrant === true && (tool.name === 'windows_desktop') === (windowsSettings.lazyTools !== false)
  }).map(tool => tool.name))
  const root = legacy ? api.selectExecutor(scope) : api.selectRoot(scope)
  const ptcSection = root.sections?.find(section => section.name === 'tools:sdk')
  const ptc = !!ptcSection || typeof root.renderSdk === 'function'
  const runCode = ptc ? (legacy ? root.describe(defaults).schemas : api.getAll(scope).map(projected))
    .find(tool => tool.name === 'run_code') : undefined
  const supportsSkills = defaults.some(tool => tool.name === 'skill')
  const skills = supportsSkills ? await ctx.skills.list({ scope, cwd }) : []
  return { legacy, defaults, requestableNames, editableNames, conditionalNames, ptc, ptcSection, runCode, skills, supportsSkills, scope, model }
}

export async function preview(ctx, facts, policy, _globalDefinitions, declarations, sources) {
  const { legacy, defaults, requestableNames = new Set(defaults.map(tool => tool.name)), editableNames = requestableNames, conditionalNames, ptcSection, ptc, runCode, skills, supportsSkills, scope, model } = facts
  const assemblyScope = facts.previewScope ?? scope
  const resolvedView = facts.resolvedToolSet?.view?.(assemblyScope)
  const resolvedNames = resolvedView instanceof Map ? new Set(resolvedView.keys()) : undefined
  const managerHidden = facts.toolManagerPolicy?.hiddenNames ?? new Set()
  const nativeNames = resolvedNames ?? new Set([...requestableNames].filter(name => !managerHidden.has(name)))
  const managerConditional = resolvedNames ? new Set() : (facts.toolManagerPolicy?.conditionalNames ?? new Set())
  const effectiveConditionalNames = resolvedNames
    ? new Set()
    : new Set([...(conditionalNames ?? []), ...managerConditional])
  const definitions = [...defaults]
  if (resolvedView) {
    const known = new Set(definitions.map(tool => tool.name))
    for (const [name, tool] of resolvedView) if (!known.has(name)) definitions.push(tool)
  }
  const defaultByName = new Map(definitions.map(tool => [tool.name, tool]))
  const fixed = name => reservedTools.has(name)
  const selected = new Map(definitions.filter(tool => nativeNames.has(tool.name)
    && !effectiveConditionalNames.has(tool.name)
    && (fixed(tool.name) || !editableNames.has(tool.name) || toolEnabled(policy, tool.name, true))).map(tool => [tool.name, tool]))
  const exposed = [...selected.values()]
  const map = new Map(exposed.map(tool => [tool.name, tool]))
  const legacySet = { view: key => key === assemblyScope ? map : new Map() }
  const transport = defaultByName.get('run_code')
  const step = { agent: assemblyScope, declarations: ptc ? [transport] : exposed, declares: tool => tool === transport || map.get(tool.name) === tool }
  let previewSet
  if (resolvedView) {
    const selectedNames = new Set(selected.keys())
    previewSet = {
      dispose() {},
      view: key => key === assemblyScope
        ? new Map([...resolvedView].filter(([name]) => selectedNames.has(name)))
        : new Map(),
    }
  }
  const assembly = await ctx.systemPrompt.assemble({
    scope: assemblyScope, modelSelection: model,
    ...(previewSet ? { toolSet: previewSet } : legacy ? { toolSet: legacySet } : { toolStep: step }),
  })
  const tools = new Map()
  const groups = new Map()
  for (const tool of definitions) {
    if (tools.has(tool.name)) continue
    const sourceInfo = sourceForDefinition(sources, tool)
    const group = sourceInfo.group
    groups.set(tool.name, group)
    const inPreset = defaultByName.has(tool.name)
    const available = inPreset && editableNames.has(tool.name)
    const conditional = effectiveConditionalNames.has(tool.name)
    const requestable = conditional ? undefined : selected.has(tool.name)
    tools.set(tool.name, {
      name: tool.name, description: tool.description, group, provider: sourceInfo.provider, source: sourceInfo.provider,
      sourceEvidence: sourceInfo.evidence, loaded: inPreset, requestable,
      requestState: conditional ? 'conditional' : requestable ? 'included' : 'excluded',
      available, conditional, defaultEnabled: inPreset && nativeNames.has(tool.name) && !conditional, enabled: selected.has(tool.name), fixed: available && fixed(tool.name),
      reason: available ? undefined : inPreset
        ? '受 DSH 门控或延迟暴露影响，无法保证开关与请求声明一致'
        : '当前预设无法单独挂载此工具',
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
  const skillRows = (supportsSkills ? skills : []).map(skill => {
    const workspace = isWorkspaceSkill(skill)
    const available = defaultByName.has('skill') && (skill.invocation?.modelInvocable !== false || skill.invocation?.userInvocable !== false)
    return {
      name: skill.name, description: skill.description, group: workspace ? 'workspace' : 'global',
      source: skill.source, workspace, available, modelInvocable: skill.invocation?.modelInvocable !== false,
      defaultEnabled: available && !policy.importedSkills.includes(skill.name), enabled: available && skillEnabled(policy, skill.name),
      tokens: estimateTextTokens(skillLine(skill)),
      line: skillLine(skill),
    }
  })
  const visibleSkills = selected.has('skill') ? skillRows.filter(skill => skill.enabled && skill.modelInvocable) : []
  const systemParts = []
  let sdkText
  for (const section of assembly.sections) {
    const text = textOf(section, assembly.variables)
    if (section.name === 'tools:sdk') sdkText = text
    else systemParts.push({ kind: section.name.startsWith('tool') ? 'tool-prompt' : 'base-system', text })
  }
  const contexts = assembly.contexts.filter(section => !excludedRuntimeSection(section.name))
    .map(section => textOf(section, assembly.variables)).filter(Boolean)
  if (contexts.length) systemParts.push({ kind: 'automatic',
    text: `<system-reminder>\nThe following information describes your current session:\n\n${contexts.join('\n\n')}\n</system-reminder>`,
  })
  if (visibleSkills.length) systemParts.push({ kind: 'skill-catalog', text: initialSkillCatalog(visibleSkills.map(skill => skill.line)) })
  const fragments = sdkText ? declarations(sdkText, groups) : []
  const sdkTools = [...new Set(fragments.map(fragment => fragment.name))]
  const schemas = ptc ? (runCode ? [runCode] : []) : assembly.tools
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
    skills: skillRows.map(({ line, modelInvocable, workspace, ...row }) => row), supportsSkills,
    count, categoryCounts,
  }
}
