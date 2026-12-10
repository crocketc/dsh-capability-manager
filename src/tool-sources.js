import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activeModuleEntries } from './active-modules.js'
import { mcpServerOf } from './tool-names.js'

const codeExtensions = new Set(['.cjs', '.js', '.mjs', '.cts', '.ts', '.mts'])
const excludedDirectories = new Set(['.git', '.github', 'coverage', 'docs', 'examples', 'fixtures', 'node_modules', 'test', 'tests', '__tests__'])
const maxFiles = 1200
const maxFileBytes = 1024 * 1024
const maxTotalBytes = 16 * 1024 * 1024
const indexVersion = 5
const unknown = { group: 'unknown', provider: '来源未知', evidence: 'unknown' }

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
    if (tokens[index].kind !== 'punctuation') continue
    if (tokens[index].value === '{') depth++
    else if (tokens[index].value === '}' && --depth === 0) return index
  }
  return -1
}

function staticToolName(tokens, open, constants) {
  const close = matchingBrace(tokens, open)
  if (close < 0) return undefined
  let depth = 1
  let expressions = 0
  const names = []
  let hasParameters = false
  for (let index = open + 1; index < close; index++) {
    const token = tokens[index]
    if (token.kind === 'punctuation') {
      if (token.value === '{') depth++
      else if (token.value === '}') depth--
      else if (['(', '['].includes(token.value)) expressions++
      else if ([')', ']'].includes(token.value)) expressions--
    }
    if (depth !== 1 || expressions !== 0) continue
    const key = token.value
    if (key === '...') return undefined
    if ((key === 'name' || key === 'parameters') && tokens[index + 1]?.value === ':') {
      if (key === 'parameters') hasParameters = true
      if (key === 'name') {
        const value = tokens[index + 2]
        const name = value?.kind === 'identifier' ? constants.get(value.value)
          : value?.kind === 'string' ? value.value : undefined
        if (!name || ![',', '}'].includes(tokens[index + 3]?.value)) return undefined
        names.push(name)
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
  const blocks = []
  const blockStack = [-1]
  for (const [index, token] of tokens.entries()) {
    blocks.push(blockStack.at(-1))
    if (token.kind !== 'punctuation') continue
    if (token.value === '{') blockStack.push(index)
    if (token.value === '}') blockStack.pop()
  }
  const constants = new Map()
  const declared = new Set()
  for (let index = 0; index < tokens.length - 4; index++) {
    const [keyword, identifier, equals, value, end] = tokens.slice(index, index + 5)
    if (!['const', 'let', 'var'].includes(keyword.value) || identifier.kind !== 'identifier') continue
    if (declared.has(identifier.value)) {
      constants.delete(identifier.value)
    } else if (keyword.value === 'const' && equals.value === '=' && value.kind === 'string' && end.value === ';') {
      constants.set(identifier.value, value.value)
    }
    declared.add(identifier.value)
  }

  for (let index = 0; index < tokens.length - 3; index++) {
    if (!['const', 'let', 'var'].includes(tokens[index].value)
      || tokens[index + 1]?.kind !== 'identifier' || tokens[index + 2]?.value !== '=') continue
    const alias = `${blocks[index]}:${tokens[index + 1].value}`
    let initializer = index + 3
    if (tokens[initializer]?.value === '(' && tokens[initializer + 1]?.value === 'defineTool'
      && tokens[initializer + 2]?.value === '(') initializer += 3
    else if (tokens[initializer]?.value === 'defineTool' && tokens[initializer + 1]?.value === '(') initializer += 2
    const name = tokens[index].value === 'const' && tokens[initializer]?.value === '{'
      ? staticToolName(tokens, initializer, constants) : undefined
    aliases.set(alias, name && !aliases.has(alias) ? { name, index } : undefined)
  }

  for (let index = 0; index < tokens.length - 3; index++) {
    if (tokens[index].value !== 'tools' || tokens[index + 1].value !== '.' || tokens[index + 2].value !== 'register' || tokens[index + 3].value !== '(') continue
    let argument = index + 4
    if (tokens[argument]?.value === 'defineTool' && tokens[argument + 1]?.value === '(') argument += 2
    if (tokens[argument]?.value !== '{') continue
    const name = staticToolName(tokens, argument, constants)
    if (name) names.add(name)
    continue
  }

  for (let index = 0; index < tokens.length - 4; index++) {
    if (tokens[index].value !== 'tools' || tokens[index + 1].value !== '.' || tokens[index + 2].value !== 'register' || tokens[index + 3].value !== '(') continue
    const alias = tokens[index + 4]
    if (alias?.kind !== 'identifier' || tokens[index + 5]?.value !== ')') continue
    for (let block = blocks[index]; block !== undefined; block = blocks[block]) {
      const key = `${block}:${alias.value}`
      if (!aliases.has(key)) continue
      const declaration = aliases.get(key)
      if (declaration && declaration.index < index) names.add(declaration.name)
      break
    }
  }
  return names
}

async function codeFiles(root, indexDir, force) {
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
  const lib = join(root, 'lib')
  const runtime = (await stat(lib).catch(() => undefined))?.isDirectory() ? lib : root
  await visit(runtime, 0)
  const names = new Map()
  const registrationFiles = []
  const scan = { names, registrationFiles }
  if (!complete) return scan
  const file = indexDir && join(indexDir, createHash('sha256').update(root).digest('hex') + '.json')
  const fingerprint = JSON.stringify(await Promise.all([...files, join(root, 'package.json')].map(async path => {
    const info = await stat(path).catch(() => undefined)
    return [path, info?.size, info?.mtimeMs, info?.ctimeMs]
  })))
  if (file && !force) {
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'))
      if (saved.version === indexVersion && saved.fingerprint === fingerprint && Array.isArray(saved.registrationFiles)) {
        return { names: new Map(saved.names), registrationFiles: saved.registrationFiles }
      }
    } catch {}
  }
  for (const path of files) {
    if (!complete) break
    let content
    try {
      content = await readFile(path, 'utf8')
      const size = Buffer.byteLength(content)
      bytes += size
      if (size > maxFileBytes || bytes > maxTotalBytes) { complete = false; break }
    } catch { complete = false; break }
    if (/\btools\s*\.\s*register\s*\(/.test(content)) registrationFiles.push(path)
    const found = staticToolNames(content)
    if (!found) continue
    for (const name of found) {
      const paths = names.get(name) ?? []
      paths.push(path)
      names.set(name, paths)
    }
  }
  if (!complete) return { names: new Map(), registrationFiles: [] }
  if (file) {
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(indexDir, { recursive: true })
      await writeFile(temporary, JSON.stringify({ version: indexVersion, fingerprint, names: [...names], registrationFiles }))
      await rename(temporary, file)
    } catch {
      // A read-only or unavailable index directory should not block the host.
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }
  return scan
}

async function packageForModule(ctx, entry) {
  const baseUrl = entry.useHostBase === true
    ? (ctx.baseUrl ?? import.meta.url)
    : (entry.baseUrl ?? ctx.baseUrl ?? import.meta.url)
  try {
    const packageService = ctx.get ? ctx.get('pluginPackages') : ctx.pluginPackages
    const fromHostResolver = packageService?.packageOf(entry.moduleName, baseUrl)
    if (fromHostResolver?.name && fromHostResolver.dir) return fromHostResolver
  } catch {}
  const moduleName = entry.moduleName
  let modulePath
  try {
    if (moduleName.startsWith('file:')) modulePath = fileURLToPath(moduleName)
    else if (isAbsolute(moduleName)) modulePath = moduleName
    else if (moduleName.startsWith('.') && baseUrl.startsWith('file:')) modulePath = fileURLToPath(new URL(moduleName, baseUrl))
    else modulePath = createRequire(baseUrl).resolve(moduleName)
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

export async function resolveToolSources(ctx, scope, definitions, { entries, indexDir, force, scans = new Map(), ptc = false } = {}) {
  const result = new Map()
  for (const definition of definitions) {
    const server = mcpServerOf(definition.name)
    if (server) result.set(definition.name, { group: 'mcp', provider: server, evidence: 'mcp-name' })
    else result.set(definition.name, unknown)
  }

  const packages = new Map()
  await Promise.all((entries ?? await activeModuleEntries(ctx, scope)).map(async entry => {
    const identity = await packageForModule(ctx, entry)
    if (!identity?.name || !identity.dir) return
    const key = `${identity.name}\u0000${identity.dir}`
    if (!packages.has(key)) packages.set(key, { identity, scan: undefined })
  }))
  await Promise.all([...packages.values()].map(async candidate => {
    const root = candidate.identity.dir
    if (!scans.has(root)) scans.set(root, codeFiles(root, indexDir, force))
    candidate.scan = await scans.get(root)
  }))

  let bundles = []
  try { bundles = await ctx.pluginManager?.listBundles?.() ?? [] } catch {}
  const candidates = new Map()
  const activePackages = []
  for (const { identity, scan } of packages.values()) {
    const bundle = bundles.find(row => row.name === identity.name)
    if (bundle?.availability === 'profile' && bundle.installed === false) continue
    activePackages.push({ identity, files: scan.registrationFiles, bundle })
    for (const [name, files] of scan.names) {
      if (!result.has(name)) continue
      const rows = candidates.get(name) ?? []
      rows.push({ identity, files, bundle })
      candidates.set(name, rows)
    }
  }
  const sourceFiles = new Map()
  async function matchesEvidence(owner, evidence) {
    for (const file of owner.files) {
      if (!sourceFiles.has(file)) sourceFiles.set(file, readFile(file, 'utf8').catch(() => ''))
      if ((await sourceFiles.get(file)).includes(evidence)) return owner
    }
  }
  await Promise.all(definitions.map(async definition => {
    const { name } = definition
    const owners = candidates.get(name)
    const server = mcpServerOf(name)
    // rc.5's bridge builds definitions dynamically and supplies projectContent.
    const projection = definition.projectContent
    if (server && typeof projection === 'function'
      && Function.prototype.toString.call(projection).includes('projections.get(exec)')) {
      result.set(name, { group: 'mcp', provider: server, evidence: 'mcp-bridge' })
      return
    }
    if (!owners && server) return
    const requireMatch = owners?.length !== 1 || !!server
    let matches = owners ?? []
    let evidence = 'package-declaration'
    if (requireMatch) {
      const handler = typeof definition.execute === 'function' && Function.prototype.toString.call(definition.execute)
      // defineTool wraps every handler in the same validator. Its authored
      // description can still tie a factory registration to an active package.
      const wrapped = handler && handler.includes('return userExecute(args, exec)')
      const description = definition.description?.trim()
      const matchText = handler && !wrapped && (owners || handler.length >= 80) ? handler
        : description?.length >= 40 ? description : undefined
      evidence = matchText === handler ? 'registered-handler' : 'registered-description'
      matches = matchText
        ? (await Promise.all((owners ?? activePackages).map(owner => matchesEvidence(owner, matchText)))).filter(Boolean)
        : []
    }
    if (matches.length !== 1) {
      result.set(name, unknown)
      return
    }
    const { identity, bundle } = matches[0]
    const repository = identity.manifest?.repository
    const official = (typeof repository === 'string' ? repository : repository?.url)
      ?.replace(/^git\+/, '').replace(/\.git$/, '') === 'https://github.com/deepseek-ai/deepseek-harness'
    const group = bundle?.availability === 'installation' || (official && identity.name.startsWith('@deepseek-ai/dsh-'))
      ? 'builtin' : 'plugin'
    result.set(name, { group, provider: identity.name, evidence })
  }))
  if (ptc) result.set('run_code', { group: 'builtin', provider: '@deepseek-ai/dsh-tool-executor-ptc', evidence: 'executor-transport' })
  return result
}

export function sourceForDefinition(sources, definition) {
  return sources?.get(definition.name) ?? unknown
}
