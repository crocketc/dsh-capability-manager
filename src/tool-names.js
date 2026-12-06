export function mcpServerOf(name) {
  if (typeof name !== 'string') return undefined
  return /^mcp__(.+?)__(.+)$/.exec(name)?.[1]
}
