export async function activeModuleEntries(ctx, scope, presetId) {
  const entries = []
  try {
    let compositions = await ctx.agentPresets?.inspectCompositions?.(scope) ?? []
    // rc.5 accepts a joined Agent context here, while acquireScope returns a
    // standing scope key. Use its retained preset inventory for budget reads.
    if (!compositions.length && presetId) {
      const current = (await ctx.agentPresets?.inspectCompositions?.() ?? []).findLast(row => row.id === presetId)
      if (current) compositions = [current]
    }
    for (const composition of compositions) {
      for (const module of composition.modules ?? []) entries.push(module)
    }
  } catch {}
  if (typeof ctx.loader?.entries === 'function') {
    for (const entry of ctx.loader.entries()) {
      if (entry.options.group || entry.disabled || entry.fiber?.state !== 2) continue
      entries.push({ moduleName: entry.options.name, baseUrl: entry.parent.tree.ctx.baseUrl })
    }
  } else try {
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
