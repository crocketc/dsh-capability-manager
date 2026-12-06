import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const MANAGER_PACKAGE = 'dsh-tool-manager'
const VERIFIED_MANAGER_VERSION = '1.6.0'
const discoveryTools = new Set(['tool_list', 'tool_find'])

async function recordsOf(ctx, scope) {
  const records = []
  try {
    const compositions = await ctx.agentPresets?.inspectCompositions?.(scope) ?? []
    for (const composition of compositions) {
      for (const entry of composition.modules ?? []) records.push(entry)
    }
  } catch {}
  try {
    const plugins = await ctx.pluginManager?.listPlugins?.() ?? []
    for (const plugin of plugins) {
      if (plugin.enabled === true && plugin.fiberPhase === 'active' && typeof plugin.moduleName === 'string') {
        records.push({ moduleName: plugin.moduleName, useHostBase: true })
      }
    }
  } catch {}
  return records
}

async function activeManager(ctx, scope) {
  const packageService = ctx.get?.('pluginPackages') ?? ctx.pluginPackages
  const matches = new Map()
  let unresolvedCandidate = false
  for (const entry of await recordsOf(ctx, scope)) {
    if (typeof entry.moduleName !== 'string' || entry.moduleName.startsWith('cordis:')) continue
    const baseUrl = entry.useHostBase === true
      ? (ctx.baseUrl ?? import.meta.url)
      : (entry.baseUrl ?? ctx.baseUrl ?? import.meta.url)
    let identity
    try { identity = packageService?.packageOf?.(entry.moduleName, baseUrl) } catch {}
    if (!identity && entry.moduleName === MANAGER_PACKAGE) unresolvedCandidate = true
    if (identity?.name !== MANAGER_PACKAGE) continue
    matches.set(`${identity.dir ?? ''}\u0000${identity.version ?? ''}`, identity)
  }
  const identities = [...matches.values()]
  return identities.length === 1 ? identities[0] : identities.length > 1 || unresolvedCandidate ? null : undefined
}

function toolManagerConfigPath(home) {
  const override = process.env.DSH_TOOL_MANAGER_CONFIG?.trim()
  if (override) return resolve(override)
  const dshHome = process.env.DSH_HOME?.trim()
  const root = dshHome ? resolve(dshHome) : (home ?? join(homedir(), '.dsh'))
  return join(root, 'tool-manager.json')
}

function strings(value) {
  return [...new Set(Array.isArray(value)
    ? value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : [])]
}

function matchesPattern(name, pattern) {
  if (!pattern.includes('*')) return name === pattern
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(name)
}

function resolvedGroups(raw, names, disabled) {
  const groups = []
  const seen = new Set()
  const claimed = new Set()
  for (const value of Array.isArray(raw) ? raw : []) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const rawName = typeof value.name === 'string' ? value.name : typeof value.id === 'string' ? value.id : ''
    const name = rawName.trim().replace(/\s+/g, ' ')
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    const patterns = strings(value.patterns)
    const tools = names.filter(tool => tool !== 'tool_list' && tool !== 'run_code'
      && !claimed.has(tool) && patterns.some(pattern => matchesPattern(tool, pattern)))
    // The manager claims every match, including disabled names, before it moves
    // to the next group, so later groups cannot revive a first-group member.
    for (const tool of tools) claimed.add(tool)
    const groupDisabled = new Set(strings(value.disabled).filter(tool => patterns.some(pattern => matchesPattern(tool, pattern))))
    const loading = value.loading === 'always' || value.loading === 'off' ? value.loading : 'ondemand'
    const activeTools = tools.filter(tool => !disabled.has(tool) && !groupDisabled.has(tool))
    groups.push({ name, loading, tools, disabled: groupDisabled, active: activeTools.length > 0 })
  }
  return groups
}

async function readSettings(home) {
  let raw
  try {
    raw = await readFile(toolManagerConfigPath(home), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { presets: {} }
    throw error
  }
  const value = JSON.parse(raw)
  return value && typeof value === 'object' && !Array.isArray(value) ? value : { presets: {} }
}

/**
 * Mirror dsh-tool-manager@1.6.0's initial-step filtering when no real Agent
 * exists yet. A selected live Agent should use DSH's own resolver instead.
 */
export async function resolveToolManagerPolicy(ctx, scope, presetId, definitions, home) {
  const names = definitions.map(tool => tool.name)
  let identity
  try { identity = await activeManager(ctx, scope) } catch {}

  if (identity === undefined) return { status: 'absent', hiddenNames: new Set(), conditionalNames: new Set() }
  if (identity === null || identity.version !== VERIFIED_MANAGER_VERSION) {
    return {
      status: 'conditional', hiddenNames: new Set(), conditionalNames: new Set(names),
      provider: identity?.name === MANAGER_PACKAGE ? identity.name : undefined,
    }
  }

  let settings
  try { settings = await readSettings(home) } catch {
    return {
      status: 'conditional', hiddenNames: new Set(), conditionalNames: new Set(names), provider: identity.name,
    }
  }
  const rawPolicy = settings.presets?.[presetId]
  const policy = rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) ? rawPolicy : {}
  const disabled = new Set(strings(policy.disabled))
  const groups = resolvedGroups(policy.groups, names, disabled)
  const activeOnDemand = groups.filter(group => group.active && group.loading === 'ondemand')
  const isMcp = policy.mode === 'mcp'
  const hiddenNames = new Set(disabled)
  for (const group of groups) {
    if (isMcp) {
      if (group.loading === 'off') for (const name of group.tools) hiddenNames.add(name)
      for (const name of group.disabled) hiddenNames.add(name)
      if (group.loading === 'ondemand') for (const name of group.tools) hiddenNames.add(name)
    } else {
      if (group.loading !== 'always') for (const name of group.tools) hiddenNames.add(name)
      for (const name of group.disabled) hiddenNames.add(name)
    }
  }

  if (names.includes('tool_list')) {
    if (isMcp || activeOnDemand.length === 0) hiddenNames.add('tool_list')
    else hiddenNames.delete('tool_list')
  }
  if (names.includes('tool_find')) {
    if (!isMcp || disabled.has('tool_find')) hiddenNames.add('tool_find')
    else hiddenNames.delete('tool_find')
  }

  const conditionalNames = new Set()

  return { status: conditionalNames.size ? 'conditional' : 'known', hiddenNames, conditionalNames, provider: identity.name }
}

