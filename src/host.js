import { estimateTextTokens, measureInitialRequest } from './measurement.js'
import { reservedTools, skillEnabled, toolEnabled } from './policy.js'
import { countRequestCapabilities, excludedRuntimeSection } from './accounting.js'

const builtinTools = new Set((
  'bash pwsh shell fs read write edit apply_patch glob grep ls list_files read_file write_file edit_file ' +
  'read_image search_files skill todo_write schedule sleep web_search web_fetch ask_user_question ' +
  'exit_plan_mode enter_plan_mode subagent subagent_fork subagent_control workflow present_files ' +
  'working_directory jobs job_start job_wait job_list job_kill job_output get_goal create_goal update_goal ' +
  'run_code session_query plan_mode plan document read_document create_document load_workspace_dependencies ' +
  'str_replace_editor wait_agent list_agents send_message interrupt_agent list_subagent_models present cordis_inspect lsp ' +
  'session_send_message list_workspace list_session schedule_create schedule_list schedule_view schedule_edit ' +
  'team_task_create team_task_list team_task_get team_task_update terminal_open terminal_send terminal_read terminal_signal terminal_close ' +
  'plugin_manager cordis_inspect_list cordis_inspect_query office_render office_convert office_recalculate'
).split(' '))

export function groupOf(name) {
  if (mcpServerOf(name)) return 'mcp'
  return builtinTools.has(name) ? 'builtin' : 'unknown'
}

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

function pluginLabel(definition) {
  const source = definition.source
  const label = typeof source === 'object' && source !== null && source.kind === 'plugin'
    ? source.plugin ?? source.name ?? source.id
    : source?.plugin
  return typeof label === 'string' && label.trim() ? label.trim()
    : typeof definition.plugin === 'string' && definition.plugin.trim() ? definition.plugin.trim()
      : '插件工具'
}

function labelForTool(name, group, definition) {
  if (group === 'mcp') return mcpServerOf(name)
  if (group === 'builtin') return '内置工具'
  return group === 'plugin' ? pluginLabel(definition) : '来源未知'
}

export function groupForDefinition(definition) {
  const known = groupOf(definition.name)
  if (known !== 'unknown') return known
  const sourcePlugin = definition.source?.plugin
  if (definition.source?.kind === 'plugin'
    || (typeof sourcePlugin === 'string' && sourcePlugin.trim())
    || (typeof definition.plugin === 'string' && definition.plugin.trim())) return 'plugin'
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
      const registry = api.view?.(agent)?.registrations
      const definitions = [...(set?.view(agent)?.values() ?? [])]
      const windowsGate = hasWindowsGate(api, definitions)
      const disabled = definitions.filter(tool => policy?.disabledTools.includes(tool.name)
        && canManageTool(tool, registry?.get(tool.name), windowsGate)).map(tool => tool.name)
      return disabled?.length ? filteredStepToolSet(set, new Set(disabled)) : set
    }
    patched[stepFilterMark] = true
    owner.resolve = patched
    return () => {
      if (owner.resolve === patched) owner.resolve = originalResolve
    }
  }

  // Compatibility with Hosts whose tool API exposes a shared scope view.
  // `tools.restrict()` alone does not hide registrations owned by the Agent.
  if (typeof api.view !== 'function') return () => {}
  const original = api.view
  function view(scope) {
    const result = original.call(this, scope)
    const policy = policyForScope(scope)
    const windowsGate = hasWindowsGate({}, [...result.visible.values()])
    const denied = [...result.visible.values()].filter(tool => policy?.disabledTools.includes(tool.name)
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
  const editableNames = new Set(defaults.filter(tool => canManageTool(tool, registrations?.get(tool.name), windowsGate)).map(tool => tool.name))
  const requestableNames = new Set(defaults.filter(tool => {
    if (registrations?.get(tool.name)?.when) return false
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
  return { legacy, defaults, requestableNames, editableNames, ptc, ptcSection, runCode, skills, supportsSkills, scope, model }
}

export async function preview(ctx, facts, policy, globalDefinitions, declarations) {
  const { legacy, defaults, requestableNames = new Set(defaults.map(tool => tool.name)), editableNames = requestableNames, ptcSection, ptc, runCode, skills, supportsSkills, scope, model } = facts
  const defaultByName = new Map(defaults.map(tool => [tool.name, tool]))
  const fixed = name => reservedTools.has(name)
  const selected = new Map(defaults.filter(tool => requestableNames.has(tool.name) && (fixed(tool.name) || !editableNames.has(tool.name) || toolEnabled(policy, tool.name, true))).map(tool => [tool.name, tool]))
  const exposed = [...selected.values()]
  const map = new Map(exposed.map(tool => [tool.name, tool]))
  const legacySet = { view: key => key === scope ? map : new Map() }
  const transport = defaultByName.get('run_code')
  const step = { agent: scope, declarations: ptc ? [transport] : exposed, declares: tool => tool === transport || map.get(tool.name) === tool }
  const assembly = await ctx.systemPrompt.assemble({
    scope, modelSelection: model, ...(legacy ? { toolSet: legacySet } : { toolStep: step }),
  })
  const tools = new Map()
  const groups = new Map()
  for (const tool of [...defaults, ...globalDefinitions]) {
    if (tools.has(tool.name)) continue
    const group = groupForDefinition(tool)
    groups.set(tool.name, group)
    const inPreset = defaultByName.has(tool.name)
    const available = inPreset && editableNames.has(tool.name)
    tools.set(tool.name, {
      name: tool.name, description: tool.description, group, source: labelForTool(tool.name, group, tool),
      available, defaultEnabled: inPreset && requestableNames.has(tool.name), enabled: selected.has(tool.name), fixed: available && fixed(tool.name),
      reason: available ? undefined : inPreset
        ? '受 DSH 门控或延迟暴露影响，无法保证开关与请求声明一致'
        : '当前预设无法单独挂载此工具',
      tokens: estimateTextTokens(JSON.stringify(projected(tool))) + 4,
    })
  }
  if (runCode && !tools.has(runCode.name)) {
    tools.set(runCode.name, {
      ...runCode, group: 'builtin', source: 'PTC 入口', available: true, defaultEnabled: true, enabled: true, fixed: true,
      tokens: estimateTextTokens(JSON.stringify(runCode)) + 4,
    })
    groups.set(runCode.name, 'builtin')
  }
  for (const row of tools.values()) {
    if (ptc && row.name !== 'run_code' && ptcSection) {
      const tool = defaultByName.get(row.name) ?? globalDefinitions.find(item => item.name === row.name)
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
