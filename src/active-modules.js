export async function activeModuleEntries(ctx, scope) {
  const entries = []
  try {
    const compositions = await ctx.agentPresets?.inspectCompositions?.(scope) ?? []
    for (const composition of compositions) {
      for (const module of composition.modules ?? []) entries.push(module)
    }
  } catch {}
  try {
    const plugins = await ctx.pluginManager?.listPlugins?.() ?? []
    for (const plugin of plugins) {
      if (plugin.enabled === true && plugin.fiberPhase === 'active' && typeof plugin.moduleName === 'string') {
        entries.push({ moduleName: plugin.moduleName, useHostBase: true })
      }
    }
  } catch {}
  const unique = new Map()
  for (const entry of entries) {
    if (typeof entry?.moduleName !== 'string' || entry.moduleName.startsWith('cordis:')) continue
    unique.set(`${entry.moduleName}\u0000${entry.baseUrl ?? ''}\u0000${entry.useHostBase === true}`, entry)
  }
  return [...unique.values()]
}
