import { readdir, readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

const codeExtensions = new Set(['.cjs', '.js', '.mjs', '.cts', '.ts', '.mts'])
const excludedDirectories = new Set(['.git', '.github', 'coverage', 'docs', 'examples', 'fixtures', 'node_modules', 'test', 'tests', '__tests__'])
const maxFiles = 1200
const maxFileBytes = 1024 * 1024
const maxTotalBytes = 16 * 1024 * 1024
const packageScans = new Map()

function mcpServerOf(name) {
  if (typeof name !== 'string') return undefined
  return /^mcp__(.+?)__(.+)$/.exec(name)?.[1]
}

function decodeString(raw) {
  const quote = raw[0]
  const body = raw.slice(1, -1)
  if (body.includes('\\')) return undefined
  return quote === '"' || quote === "'" || quote === '`' ? body : undefined
}

function regexCanStart(previous) {
  return !previous || ['(', '[', '{', ',', ':', '=', '=>', '!', '?', 'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', '&&', '||', '??', ';'].includes(previous.value)
}

function skipRegex(source, start) {
  let characterClass = false
  for (let index = start + 1; index < source.length; index++) {
    const character = source[index]
    if (character === '\\') { index++; continue }
    if (character === '[') characterClass = true
    else if (character === ']') characterClass = false
    else if (character === '/' && !characterClass) {
      while (/[A-Za-z]/.test(source[index + 1] ?? '')) index++
      return index + 1
    }
    if (character === '\n' || character === '\r') return start + 1
  }
  return start + 1
}

function tokensOf(source) {
  const tokens = []
  for (let index = 0; index < source.length;) {
    const character = source[index]
    if (/\s/.test(character)) { index++; continue }
    if (character === '/' && source[index + 1] === '/') {
      index = source.indexOf('\n', index + 2)
      if (index < 0) break
      continue
    }
    if (character === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2)
      if (close < 0) return undefined
      index = close + 2
      continue
    }
    if (character === '/' && regexCanStart(tokens.at(-1))) {
      const end = skipRegex(source, index)
      if (end !== index + 1) { tokens.push({ kind: 'opaque', value: '<regex>' }); index = end; continue }
    }
    if (character === '"' || character === "'" || character === '`') {
      const start = index
      let closed = false
      for (index++; index < source.length; index++) {
        if (source[index] === '\\') { index++; continue }
        if (source[index] === character) { index++; closed = true; break }
      }
      if (!closed) return undefined
      const raw = source.slice(start, index)
      tokens.push({ kind: character === '`' ? 'template' : 'string', value: decodeString(raw) })
      continue
    }
    if (/[A-Za-z_$]/.test(character)) {
      const start = index++
      while (/[A-Za-z0-9_$]/.test(source[index] ?? '')) index++
      tokens.push({ kind: 'identifier', value: source.slice(start, index) })
      continue
    }
    const operator = ['...', '=>', '?.', '??', '&&', '||', '==', '!=', '>=', '<='].find(value => source.startsWith(value, index))
    if (operator) { tokens.push({ kind: 'punctuation', value: operator }); index += operator.length; continue }
    tokens.push({ kind: 'punctuation', value: character })
    index++
  }
  return tokens
}

function matchingBrace(tokens, start) {
  let depth = 0
  for (let index = start; index < tokens.length; index++) {
    if (tokens[index].value === '{') depth++
    else if (tokens[index].value === '}' && --depth === 0) return index
  }
  return -1
}

function staticToolName(tokens, open) {
  const close = matchingBrace(tokens, open)
  if (close < 0) return undefined
  let depth = 1
  const names = []
  let hasParameters = false
  for (let index = open + 1; index < close; index++) {
    const token = tokens[index]
    if (token.value === '{') depth++
    else if (token.value === '}') depth--
    if (depth !== 1) continue
    const key = token.kind === 'string' ? token.value : token.value
    if (key === '...' || token.value === '[') return undefined
    if ((key === 'name' || key === 'parameters') && tokens[index + 1]?.value === ':') {
      if (key === 'parameters') hasParameters = true
      if (key === 'name') {
        const value = tokens[index + 2]
        if (value?.kind !== 'string' || typeof value.value !== 'string' || value.value === '') return undefined
        names.push(value.value)
      }
    }
  }
  return hasParameters && names.length === 1 ? names[0] : undefined
}

function staticToolNames(source) {
  const tokens = tokensOf(source)
  if (!tokens) return undefined
  const names = new Set()
  const aliases = new Map()
  const ambiguousAliases = new Set()
  const aliasOccurrences = new Map()

  for (let index = 0; index < tokens.length - 3; index++) {
    if (!['const', 'let', 'var'].includes(tokens[index].value)
      || tokens[index + 1]?.kind !== 'identifier' || tokens[index + 2]?.value !== '=') continue
    const alias = tokens[index + 1].value
    let initializer = index + 3
    if (tokens[initializer]?.value === '(' && tokens[initializer + 1]?.value === 'defineTool'
      && tokens[initializer + 2]?.value === '(') initializer += 3
    else if (tokens[initializer]?.value === 'defineTool' && tokens[initializer + 1]?.value === '(') initializer += 2
    const name = tokens[initializer]?.value === '{' ? staticToolName(tokens, initializer) : undefined
    if (!name) continue
    if (aliases.has(alias)) ambiguousAliases.add(alias)
    aliases.set(alias, name)
  }

  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].kind === 'identifier' && aliases.has(tokens[index].value)) {
      const positions = aliasOccurrences.get(tokens[index].value) ?? []
      positions.push(index)
      aliasOccurrences.set(tokens[index].value, positions)
    }
  }

  for (let index = 0; index < tokens.length - 3; index++) {
    if (tokens[index].value !== 'tools' || tokens[index + 1].value !== '.' || tokens[index + 2].value !== 'register' || tokens[index + 3].value !== '(') continue
    let argument = index + 4
    if (tokens[argument]?.value === 'defineTool' && tokens[argument + 1]?.value === '(') argument += 2
    if (tokens[argument]?.value !== '{') continue
    const name = staticToolName(tokens, argument)
    if (name) names.add(name)
    continue
  }

  for (let index = 0; index < tokens.length - 4; index++) {
    if (tokens[index].value !== 'tools' || tokens[index + 1].value !== '.' || tokens[index + 2].value !== 'register' || tokens[index + 3].value !== '(') continue
    const alias = tokens[index + 4]
    if (alias?.kind !== 'identifier' || tokens[index + 5]?.value !== ')' || ambiguousAliases.has(alias.value)) continue
    if (aliasOccurrences.get(alias.value)?.length !== 2) continue
    const name = aliases.get(alias.value)
    if (name) names.add(name)
  }
  return names
}

async function codeFiles(root) {
  const files = []
  let bytes = 0
  let complete = true
  async function visit(directory, depth) {
    if (depth > 10 || !complete) return
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { complete = false; return }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!complete) return
      if (entry.isDirectory()) {
        if (!excludedDirectories.has(entry.name) && !entry.name.startsWith('.')) await visit(join(directory, entry.name), depth + 1)
      } else if (entry.isFile() && codeExtensions.has(extname(entry.name).toLowerCase())
        && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.d.mts') && !entry.name.endsWith('.d.cts')
        && !entry.name.endsWith('.map')) {
        files.push(join(directory, entry.name))
        if (files.length > maxFiles) complete = false
      }
    }
  }
  await visit(root, 0)
  const names = new Set()
  for (const file of files) {
    if (!complete) break
    let content
    try {
      content = await readFile(file, 'utf8')
      const size = Buffer.byteLength(content)
      bytes += size
      if (size > maxFileBytes || bytes > maxTotalBytes) { complete = false; break }
    } catch { complete = false; break }
    const found = staticToolNames(content)
    if (!found) { complete = false; break }
    for (const name of found) names.add(name)
  }
  return { names, complete }
}

function scanPackage(root) {
  if (!packageScans.has(root)) packageScans.set(root, codeFiles(root))
  return packageScans.get(root)
}

async function packageForModule(ctx, entry) {
  const baseUrl = entry.useHostBase === true
    ? (ctx.baseUrl ?? import.meta.url)
    : (entry.baseUrl ?? ctx.baseUrl ?? import.meta.url)
  try {
    const packageService = ctx.get?.('pluginPackages') ?? ctx.pluginPackages
    const fromHostResolver = packageService?.packageOf(entry.moduleName, baseUrl)
    if (fromHostResolver?.name && fromHostResolver.dir) return fromHostResolver
  } catch {}
  const moduleName = entry.moduleName
  let modulePath
  try {
    if (moduleName.startsWith('file:')) modulePath = fileURLToPath(moduleName)
    else if (isAbsolute(moduleName)) modulePath = moduleName
    else if (moduleName.startsWith('.') && baseUrl.startsWith('file:')) modulePath = fileURLToPath(new URL(moduleName, baseUrl))
  } catch {}
  if (!modulePath) return undefined
  let current = dirname(modulePath)
  const root = parse(current).root
  while (true) {
    try {
      const manifestPath = join(current, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (typeof manifest.name === 'string' && manifest.name.trim()) {
        return { name: manifest.name.trim(), version: manifest.version, dir: current, manifestPath, manifest }
      }
    } catch {}
    if (current === root) return undefined
    current = dirname(current)
  }
}

async function activeModuleEntries(ctx, scope) {
  const entries = []
  try {
    for (const composition of ctx.agentPresets?.inspectCompositions?.(scope) ?? []) {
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
    if (typeof entry.moduleName !== 'string' || entry.moduleName.startsWith('cordis:')) continue
    unique.set(`${entry.moduleName}\u0000${entry.baseUrl ?? ''}`, entry)
  }
  return [...unique.values()]
}

export async function resolveToolSources(ctx, scope, definitions) {
  const result = new Map()
  for (const definition of definitions) {
    const server = mcpServerOf(definition.name)
    if (server) result.set(definition.name, { group: 'mcp', provider: server, evidence: 'mcp-name' })
    else result.set(definition.name, { group: 'unknown', provider: '来源未知', evidence: 'unknown' })
  }

  let entries
  try { entries = await activeModuleEntries(ctx, scope) } catch { return result }
  const packages = new Map()
  await Promise.all(entries.map(async entry => {
    const identity = await packageForModule(ctx, entry)
    if (!identity?.name || !identity.dir) return
    const key = `${identity.name}\u0000${identity.dir}`
    if (!packages.has(key)) packages.set(key, { identity, scan: undefined })
  }))
  await Promise.all([...packages.values()].map(async candidate => {
    candidate.scan = await scanPackage(candidate.identity.dir)
  }))

  let bundles = []
  try { bundles = await ctx.pluginManager?.listBundles?.() ?? [] } catch {}
  const candidates = new Map()
  for (const { identity, scan } of packages.values()) {
    if (!scan?.complete) continue
    for (const name of scan.names) {
      if (!result.has(name)) continue
      const rows = candidates.get(name) ?? []
      rows.push({ identity, bundle: bundles.find(row => row.name === identity.name) })
      candidates.set(name, rows)
    }
  }
  for (const [name, owners] of candidates) {
    if (result.get(name)?.evidence === 'mcp-name') {
      result.set(name, { group: 'unknown', provider: '来源未知', evidence: 'unknown' })
      continue
    }
    if (owners.length !== 1) continue
    const { identity, bundle } = owners[0]
    let group
    if (bundle?.availability === 'installation') group = 'builtin'
    else if (bundle?.availability === 'profile' && bundle.installed === true) group = 'plugin'
    else continue
    result.set(name, { group, provider: identity.name, evidence: 'package-declaration' })
  }
  return result
}

export function sourceForDefinition(sources, definition) {
  return sources?.get(definition.name) ?? { group: 'unknown', provider: '来源未知', evidence: 'unknown' }
}

export function invalidateToolSourceCache() {
  packageScans.clear()
}

