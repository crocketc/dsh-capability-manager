import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply } from '../src/index.js'

const toolManagerPackage = {
  name: 'dsh-tool-manager', moduleName: 'dsh-tool-manager', version: '1.6.0',
  files: { 'dist/index.js': `
    export function apply(ctx) {
      const tools = ctx.tools
      tools.register({ name: 'tool_list', description: 'List groups', parameters: {} })
      tools.register({ name: 'tool_find', description: 'Find a tool', parameters: {} })
    }
  ` },
}
const toolManagerCompatPackage = { ...toolManagerPackage, version: '1.7.0' }
const activeToolManager = [{ moduleName: 'dsh-tool-manager', enabled: true, fiberPhase: 'active' }]
const installedToolManager = [{ name: 'dsh-tool-manager', availability: 'profile', installed: true }]

async function runtime(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-capability-catalog-'))
  const previous = process.env.DSH_HOME
  const previousConfig = process.env.DSH_TOOL_MANAGER_CONFIG
  process.env.DSH_HOME = home
  delete process.env.DSH_TOOL_MANAGER_CONFIG
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    if (previousConfig === undefined) delete process.env.DSH_TOOL_MANAGER_CONFIG
    else process.env.DSH_TOOL_MANAGER_CONFIG = previousConfig
    await rm(home, { recursive: true, force: true })
  })

  const presetIds = ['standard', 'ptc', 'minimal', 'cordis', 'custom']
  const scopes = new Map(presetIds.map(id => [id, { id }]))
  const packages = new Map()
  for (const fixture of options.packages ?? []) {
    const dir = join(home, 'packages', fixture.name.replaceAll('/', '_'))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: fixture.name, version: '1.0.0' }))
    for (const [path, source] of Object.entries(fixture.files ?? {})) {
      const file = join(dir, path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, source)
    }
    packages.set(fixture.moduleName, { name: fixture.name, version: fixture.version ?? '1.0.0', dir, manifestPath: join(dir, 'package.json') })
  }
  const definitions = new Map([
    ['standard', [
      { name: 'read', description: 'Read a file', parameters: {}, source: { kind: 'dsh' } },
      { name: 'observe', description: 'Observe context', parameters: {}, source: { kind: 'plugin', plugin: 'context-tools' } },
    ]],
    ['ptc', [
      { name: 'run_code', description: 'Execute code', parameters: { type: 'object' } },
      { name: 'bash', description: 'Run a command', parameters: {} },
      { name: 'mcp__docs__search', description: 'Search docs', parameters: {} },
    ]],
    ['minimal', [{ name: 'todo_write', description: 'Update tasks', parameters: {} }]],
    ['cordis', [
      { name: 'mcp__docs__search', description: 'Search docs', parameters: {} },
      { name: 'mcp__docs__lookup', description: 'Look up docs', parameters: {} },
      { name: 'mcp__gated__snapshot', description: 'Gated MCP tool', parameters: {} },
      { name: 'mcp__deferred__search', description: 'Deferred MCP tool', parameters: {}, deferLoading: true },
      { name: 'windows_desktop', description: 'Reveal desktop tools', parameters: {} },
      { name: 'mcp__windows__Snapshot', description: 'Inspect desktop', parameters: {} },
      { name: 'third_party', description: 'A callable tool', parameters: {} },
    ]],
    ['custom', [{ name: 'custom_plugin_tool', description: 'A custom tool', parameters: {}, plugin: 'custom-tools' }]],
  ])
  for (const [presetId, tools] of Object.entries(options.presetTools ?? {})) {
    definitions.get(presetId)?.push(...tools)
  }
  if (options.toolManagerConfigText !== undefined) {
    await writeFile(join(home, 'tool-manager.json'), options.toolManagerConfigText)
  } else if (options.toolManagerConfig !== undefined) {
    await writeFile(join(home, 'tool-manager.json'), JSON.stringify(options.toolManagerConfig))
  }
  const internalOnly = { name: 'cordis_inspect', description: 'Inspect DSH internals', parameters: {} }
  let route
  const handlers = new Map()
  const agents = new Map()
  const registrations = new Map()
  for (const [presetId, tools] of definitions) {
    registrations.set(presetId, new Map(tools.map(tool => [tool.name, {
      definition: tool,
      ...(tool.name === 'mcp__gated__snapshot' ? { when: () => false } : {}),
    }])))
  }
  const sdkText = tools => {
    const entries = tools.map(tool => `  ${tool.name}: { value: string };\n`).join('')
    return [
      'interface ToolArgsMap {\n' + entries + '}',
      'interface ToolOutputMap {\n' + entries + '}',
      'type ToolName = keyof ToolOutputMap',
    ].join('\n\n')
  }
  const ctx = {
    tools: {
      getAll(scope) { return scope ? definitions.get(scope.id) ?? [] : [...definitions.values()].flat().concat(internalOnly) },
      ...(options.resolveTools ? { async resolve(input) { return options.resolveTools(input, definitions) } } : {}),
      view(scope) {
        const tools = scope ? definitions.get(scope.id) ?? [] : [...definitions.values()].flat()
        return { visible: new Map(tools.map(tool => [tool.name, tool])), registrations: registrations.get(scope?.id) ?? new Map() }
      },
      selectRoot(scope) {
        return scope?.id === 'ptc'
          ? { sections: [{ name: 'tools:sdk', text: tools => sdkText(tools) }] }
          : { sections: [] }
      },
    },
    skills: { list: async () => [] },
    agents: { get: id => agents.get(id) },
    agentPresets: {
      defaultId: 'standard',
      composedPreset: scope => scope?.id,
      list: async () => presetIds.map(id => ({ id })),
      acquireScope: async id => ({ key: scopes.get(id), async [Symbol.asyncDispose]() {} }),
      inspectCompositions: scope => scope === scopes.get(scope?.id)
        ? [{ id: scope.id, modules: options.compositions?.[scope.id] ?? [], leakedServices: [] }]
        : [],
    },
    pluginPackages: { packageOf: specifier => packages.get(specifier) },
    pluginManager: {
      listPlugins: async () => options.plugins ?? [],
      listBundles: async () => options.bundles ?? [],
    },
    workspaceRegistry: { list: () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    llm: { listProviders: () => [] },
    connection: { fetch: { register: entry => { route = entry.fetch } } },
    logger: { warn() {}, debug() {} },
    on: (event, handler) => handlers.set(event, handler),
    effect: create => create(),
    systemPrompt: {
      async assemble({ scope, toolStep, toolSet }) {
        const sections = scope.id === 'ptc'
          ? [{ name: 'tools:sdk', text: sdkText(definitions.get('ptc').filter(tool => tool.name !== 'run_code' && toolStep.declares(tool))), interpolate: false }]
          : []
        const tools = toolSet ? [...toolSet.view(scope).values()] : toolStep.declarations
        return { sections, contexts: [], variables: {}, tools }
      },
    },
  }
  if (options.compatTools) {
    // Mirror dsh-tool-manager@1.7.0 registry-compat: the DSH 0.3 service keeps
    // getAll()/selectRoot() while gaining 0.2.x projections whose selectExecutor
    // reports a renderSdk function and only the ptc-only section.
    ctx.tools.definitions = scope => ctx.tools.getAll(scope)
    ctx.tools.selectExecutor = () => ({
      renderSdk: definitions => '',
      describe: () => ({ schemas: [{ name: 'run_code', description: 'Execute code', parameters: { type: 'object' } }] }),
      sections: [{ name: 'tools:ptc-only', text: 'PTC only guidance' }],
    })
  }
  await apply(ctx)
  const post = body => route(new Request('http://localhost/api/dsh-capability-manager', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-capability-manager': '1' },
      body: JSON.stringify(body),
    }))
  const addMcpSchema = (tool, scopes = presetIds) => {
    for (const presetId of scopes) {
      definitions.get(presetId).push(tool)
      registrations.get(presetId).set(tool.name, { definition: tool })
    }
    handlers.get('tools/change')?.()
  }
  const removeMcpSchema = (name, scopes = presetIds) => {
    for (const presetId of scopes) {
      definitions.set(presetId, definitions.get(presetId).filter(tool => tool.name !== name))
      registrations.get(presetId).delete(name)
    }
    handlers.get('tools/change')?.()
  }
  return { post, addMcpSchema, removeMcpSchema, handlers, home, scopes, setAgent: (id, agent) => agents.set(id, agent) }
}

test('Windows MCP shows why each tool is or is not in the first request without offering permanent switches', async t => {
  const { post, home } = await runtime(t)
  for (const [plugin, expected, count, entryReason, mcpReason] of [
    [{}, [], 3, /默认未获 Windows 控制授权/, /默认未获 Windows 控制授权/],
    [{ defaultGrant: true }, ['windows_desktop'], 3, /按需暴露的入口/, /授权后按需提供|通过 windows_desktop 按需提供/],
    [{ defaultGrant: true, lazyTools: false }, ['mcp__windows__Snapshot'], 4, /直接暴露.*无需.*入口/, /直接暴露给模型/],
  ]) {
    await writeFile(join(home, 'dsh-windows-mcp.settings.json'), JSON.stringify({ plugin }))
    const response = await post({ action: 'state', presetId: 'cordis' })
    assert.equal(response.status, 200)
    const state = await response.json()
    const windowsTools = state.tools.filter(tool => ['windows_desktop', 'mcp__windows__Snapshot'].includes(tool.name))
    assert.deepEqual(windowsTools.filter(tool => tool.defaultEnabled).map(tool => tool.name), expected)
    assert.ok(windowsTools.every(tool => !tool.available))
    assert.match(windowsTools.find(tool => tool.name === 'windows_desktop').reason, entryReason)
    assert.match(windowsTools.find(tool => tool.name === 'mcp__windows__Snapshot').reason, mcpReason)
    assert.equal(state.budget.categoryCounts.mcp, count)
  }
})

test('the catalog uses the selected Agent scope and leaves unproven providers unknown', async t => {
  const { post } = await runtime(t)
  const response = await post({ action: 'state', presetId: 'standard' })
  assert.equal(response.status, 200)
  const { tools } = await response.json()

  assert.equal(tools.some(tool => tool.name === 'cordis_inspect'), false)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  assert.deepEqual([byName.get('read').group, byName.get('read').source], ['unknown', '来源未知'])
  assert.deepEqual([byName.get('observe').group, byName.get('observe').source], ['unknown', '来源未知'])
  assert.equal(byName.has('mcp__docs__search'), false)
  assert.equal(byName.has('third_party'), false)

  for (const presetId of ['standard', 'ptc', 'minimal', 'cordis', 'custom']) {
    const stateResponse = await post({ action: 'state', presetId })
    assert.equal(stateResponse.status, 200)
    const presetTools = new Map((await stateResponse.json()).tools.map(tool => [tool.name, tool]))
    const ownTool = {
      standard: 'read', ptc: 'bash', minimal: 'todo_write',
      cordis: 'mcp__docs__search', custom: 'custom_plugin_tool',
    }[presetId]
    assert.equal(presetTools.get(ownTool).available, true, `${presetId} tool is available`)
    assert.equal(presetTools.get(ownTool).defaultEnabled, true, `${presetId} tool is enabled by default`)
    assert.equal(presetTools.get('cordis_inspect'), undefined)
  }
})

test('the selected Agent catalog shows provider evidence separately from loading and requestability', async t => {
  const { post } = await runtime(t, {
    packages: [{ name: '@acme/context-tools', moduleName: '@acme/context-tools', files: {
      'src/index.js': "const definition = defineTool({ name: 'observe', description: 'Observe context', parameters: {} }); export function apply(ctx) { ctx.tools.register(definition) }",
    } }],
    compositions: { standard: [{ moduleName: '@acme/context-tools', baseUrl: 'file:///profile/preset.yml', useHostBase: true }] },
    bundles: [{ name: '@acme/context-tools', availability: 'profile', installed: true }],
  })
  const initial = await (await post({ action: 'state', presetId: 'standard' })).json()
  const byName = new Map(initial.tools.map(tool => [tool.name, tool]))

  assert.deepEqual([byName.get('observe').group, byName.get('observe').provider, byName.get('observe').sourceEvidence],
    ['plugin', '@acme/context-tools', 'package-declaration'])
  assert.deepEqual([byName.get('observe').loaded, byName.get('observe').requestable], [true, true])
  assert.deepEqual([byName.get('read').group, byName.get('read').provider, byName.get('read').loaded], ['unknown', '来源未知', true])
  assert.equal(byName.has('third_party'), false, 'a tool exposed only by another preset is outside the selected Agent catalog')

  const disabled = await (await post({ action: 'state', presetId: 'standard', draft: {
    disabledTools: ['observe'], enabledTools: [], disabledSkills: [], enabledSkills: [],
  } })).json()
  const disabledObserve = disabled.tools.find(tool => tool.name === 'observe')
  assert.deepEqual([disabledObserve.loaded, disabledObserve.requestable, disabledObserve.enabled], [true, false, false])
  assert.equal(initial.budget.count, 2)
  assert.equal(disabled.budget.count, 1)
})

test('the captured first request keeps its source after the registered tool changes', async t => {
  const { post, handlers, scopes, setAgent, removeMcpSchema, addMcpSchema } = await runtime(t, {
    packages: [{ name: '@acme/context-tools', moduleName: '@acme/context-tools', files: {
      'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'observe', description: 'Observe context', parameters: {} })) }",
    } }],
    compositions: { standard: [{ moduleName: '@acme/context-tools', baseUrl: 'file:///profile/preset.yml', useHostBase: true }] },
    bundles: [{ name: '@acme/context-tools', availability: 'profile', installed: true }],
  })
  const sessionId = 'session-12345678'
  const agent = { id: 'standard', ctx: scopes.get('standard') }
  setAgent(sessionId, agent)
  handlers.get('agent/created')?.({ agent, source: 'startup' })

  const session = {
    id: sessionId,
    header: { agentPreset: 'standard', cwd: 'C:\\workspace', isSeeded: false },
    ownEvents: () => [
      { type: 'step/start', seq: 1, data: { turn: 0, step: 0 } },
      { type: 'request/header', seq: 2, data: { reason: 'initial', header: {
        config: { provider: 'test-provider', model: 'test-model' },
        tools: [{ name: 'observe', description: 'Observe context', parameters: {} }],
      } } },
      { type: 'assistant/message', seq: 3, data: { turn: 0, step: 0, usage: { inputTokens: 12 } } },
    ],
  }
  const declared = { name: 'observe', description: 'Observe context', parameters: {} }
  const toolSet = { view: () => new Map([['observe', declared]]) }
  await handlers.get('system-prompt/assemble')(null, { scope: agent, signal: new AbortController().signal, toolSet },
    async () => ({ sections: [], tools: [declared] }))
  handlers.get('session/event')?.(session, { type: 'request/header', data: { reason: 'initial' } })
  removeMcpSchema('observe', ['standard'])
  addMcpSchema({ ...declared, description: 'Replacement' }, ['standard'])
  handlers.get('session/event')?.(session, { type: 'assistant/message' })

  const state = await (await post({ action: 'state', presetId: 'standard', sessionId })).json()
  assert.ok(state.actual.budget.breakdown.some(row => row.key === 'plugin-tools'),
    'the captured request record attributes the declared tool to its active preset package')
  assert.equal(state.actual.budget.breakdown.some(row => row.key === 'unknown-tools'), false)
  assert.equal(state.actual.budget.toolRows[0].provider, '@acme/context-tools')
})

test('a new preset scope replaces cached source evidence when the composition changes', async t => {
  const compositions = { standard: [
    { moduleName: '@acme/context-tools', baseUrl: 'file:///profile/preset.yml', useHostBase: true },
    { moduleName: '@acme/overlap', baseUrl: 'file:///profile/preset.yml', useHostBase: true },
  ] }
  const { post, scopes } = await runtime(t, {
    packages: [
      { name: '@acme/context-tools', moduleName: '@acme/context-tools', files: {
        'src/index.js': "const definition = { name: 'observe', description: 'Observe context', parameters: {} }; export function apply(ctx) { ctx.tools.register(definition) }",
      } },
      { name: '@acme/overlap', moduleName: '@acme/overlap', files: {
        'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'observe', description: 'Duplicate', parameters: {} })) }",
      } },
      { name: '@acme/not-loaded', moduleName: '@acme/not-loaded', files: {
        'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'read', description: 'Static only', parameters: {} })) }",
      } },
    ],
    compositions,
    bundles: [
      { name: '@acme/context-tools', availability: 'profile', installed: true },
      { name: '@acme/overlap', availability: 'profile', installed: true },
      { name: '@acme/not-loaded', availability: 'profile', installed: true },
    ],
  })
  const first = await (await post({ action: 'state', presetId: 'standard' })).json()
  const observe = first.tools.find(tool => tool.name === 'observe')
  assert.deepEqual([observe.group, observe.provider, observe.sourceEvidence], ['unknown', '来源未知', 'unknown'])

  compositions.standard.pop()
  scopes.set('standard', { id: 'standard' })
  const afterUnload = await (await post({ action: 'state', presetId: 'standard' })).json()
  const singleOwner = afterUnload.tools.find(tool => tool.name === 'observe')
  assert.deepEqual([singleOwner.group, singleOwner.provider, singleOwner.sourceEvidence],
    ['plugin', '@acme/context-tools', 'package-declaration'])
  assert.deepEqual([afterUnload.tools.find(tool => tool.name === 'read').group,
    afterUnload.tools.find(tool => tool.name === 'read').provider], ['unknown', '来源未知'],
  'an installed package outside the active preset composition is not source evidence')
})

test('a global package needs a live loader entry before it can provide source evidence', async t => {
  const plugin = { moduleName: '@acme/context-tools', enabled: true, fiberPhase: 'active' }
  const { post, handlers } = await runtime(t, {
    packages: [{ name: '@acme/context-tools', moduleName: '@acme/context-tools', files: {
      'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'observe', description: 'Observe context', parameters: {} })) }",
    } }],
    plugins: [plugin],
    bundles: [{ name: '@acme/context-tools', availability: 'profile', installed: true }],
  })
  const before = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(before.tools.find(tool => tool.name === 'observe').provider, '@acme/context-tools')

  plugin.fiberPhase = 'unloading'
  handlers.get('plugin-manager/changed')()
  const after = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.deepEqual([after.tools.find(tool => tool.name === 'observe').group,
    after.tools.find(tool => tool.name === 'observe').provider], ['unknown', '来源未知'])
})

test('oversized client bundles do not hide server-side tool registration', async t => {
  const pkg = { name: 'fixture-sidebar', moduleName: 'fixture-sidebar', files: {
    'lib/client.js': ' '.repeat(1024 * 1024 + 1),
    'lib/index.js': "ctx.tools.register({ name: 'sidebar_open', parameters: {} })",
  } }
  const { post } = await runtime(t, {
    packages: [pkg],
    plugins: [{ moduleName: pkg.moduleName, enabled: true, fiberPhase: 'active' }],
    presetTools: { standard: [{ name: 'sidebar_open', parameters: {} }] },
  })
  const state = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(state.tools.find(row => row.name === 'sidebar_open').provider, pkg.name)
})

test('a registered tool can be attributed to its imported definition factory', async t => {
  const description = 'Load on-demand tools and return their full parameter schemas.'
  const execute = async (args, exec) => bridge.find(exec?.agent, args)
  const factory = `export function createDefinitions(bridge) {
    return [{ name: FIND_TOOL, description: ${JSON.stringify(description)}, execute: ${execute} }];
  }`
  const manager = { name: 'fixture-tool-manager', moduleName: 'fixture-tool-manager', files: {
    'dist/index.js': "import { createDefinitions } from './factory.js';\nfor (const definition of createDefinitions(bridge)) tools.register(definition);",
    'dist/factory.js': factory,
  } }
  const unrelated = { name: 'fixture-unrelated', moduleName: 'fixture-unrelated', files: {
    'dist/index.js': "tools.register({ name: 'unrelated', parameters: {} })",
    'dist/factory.js': factory,
  } }
  const { post } = await runtime(t, {
    packages: [manager, unrelated],
    plugins: [manager, unrelated].map(({ moduleName }) => ({ moduleName, enabled: true, fiberPhase: 'active' })),
    presetTools: { standard: [{ name: 'tool_find', description, execute, parameters: {} }] },
  })
  const state = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(state.tools.find(row => row.name === 'tool_find').provider, manager.name)
})

test('known rc.5 built-ins require an active host package and respect explicit registration evidence', async t => {
  const builtins = ['pwsh', 'subagent', 'workflow'].map(tool => {
    const name = `@deepseek-ai/dsh-tool-${tool}`
    return { name, moduleName: name, version: '0.2.2-rc.5' }
  })
  const override = { name: 'fixture-workflow', moduleName: 'fixture-workflow', files: {
    'index.js': "ctx.tools.register({ name: 'workflow', parameters: {} })",
  } }
  const names = ['pwsh', 'subagent', 'subagent_fork', 'workflow']
  const definitions = names.map(name => ({ name, parameters: {} }))
  const { post } = await runtime(t, {
    packages: [...builtins, override],
    compositions: {
      standard: builtins,
      custom: [...builtins, override],
    },
    presetTools: { standard: definitions, minimal: definitions, custom: definitions },
  })
  async function rows(presetId) {
    const state = await (await post({ action: 'state', presetId })).json()
    return new Map(state.tools.map(row => [row.name, row]))
  }
  const standard = await rows('standard')
  for (const [index, name] of names.entries()) {
    assert.equal(standard.get(name).group, 'builtin')
    assert.equal(standard.get(name).provider, builtins[[0, 1, 1, 2][index]].name)
  }
  assert.equal((await rows('minimal')).get('pwsh').group, 'unknown')
  assert.equal((await rows('custom')).get('workflow').provider, override.name)
})

test('independent registration functions can reuse a local tool alias', async t => {
  const pkg = { name: 'fixture-search', moduleName: 'fixture-search', files: {
    'index.js': `
      function mountGlob(ctx) {
        const tool = { name: 'glob', parameters: {} };
        ctx.tools.register(tool);
      }
      function mountGrep(ctx) {
        const tool = { name: 'grep', parameters: {} };
        ctx.tools.register(tool);
      }
    `,
  } }
  const { post } = await runtime(t, {
    packages: [pkg],
    plugins: [{ moduleName: pkg.moduleName, enabled: true, fiberPhase: 'active' }],
    presetTools: { standard: ['glob', 'grep'].map(name => ({ name, parameters: {} })) },
  })
  const { budget } = await (await post({ action: 'state', presetId: 'standard' })).json()
  const rows = budget.toolRows.filter(({ name }) => name === 'glob' || name === 'grep')
  assert.deepEqual(rows.map(({ name, provider }) => [name, provider]), [
    ['glob', 'fixture-search'], ['grep', 'fixture-search'],
  ])
})

test('the budget resolves the effective same-name definition and manual refresh reloads package evidence', async t => {
  const first = { name: 'fixture-first', moduleName: 'fixture-first', files: {
    'index.js': "ctx.tools.register({ name: 'collision', parameters: {}, execute: () => 'first' })",
  } }
  const second = { name: 'fixture-second', moduleName: 'fixture-second', files: {
    'index.js': "ctx.tools.register({ name: 'collision', parameters: {}, execute: () => 'second' })",
  } }
  const definition = { name: 'collision', description: 'Scoped capability', parameters: {}, execute: () => 'second' }
  const { post, home, addMcpSchema, removeMcpSchema } = await runtime(t, {
    packages: [first, second],
    plugins: [first, second].map(({ moduleName }) => ({ moduleName, enabled: true, fiberPhase: 'active' })),
    presetTools: { standard: [definition] },
  })
  const state = async refresh => (await post({ action: 'state', presetId: 'standard', refresh })).json()
  const row = state => state.budget.toolRows.find(tool => tool.name === 'collision')
  const initial = await state()
  assert.equal(row(initial).provider, 'fixture-second')

  removeMcpSchema('collision', ['standard'])
  addMcpSchema({ ...definition, execute: () => 'first' }, ['standard'])
  const replaced = await state()
  assert.equal(row(replaced).provider, 'fixture-first')
  assert.equal(row(replaced).tokens, row(initial).tokens)
  assert.equal(replaced.budget.count, initial.budget.count)
  assert.equal(replaced.budget.total, initial.budget.total)

  for (const { name } of [first, second]) {
    await writeFile(join(home, 'packages', name, 'index.js'), 'export {}')
  }
  assert.equal(row(await state()).provider, 'fixture-first')
  assert.equal(row(await state(true)).group, 'unknown')
})

test('an installation-provided DSH resource tool stays built in when also declared by the profile', async t => {
  const { post, addMcpSchema } = await runtime(t, {
    packages: [{ name: '@deepseek-ai/dsh-tool-mcp', moduleName: '@deepseek-ai/dsh-tool-mcp', files: {
      'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'list_mcp_resources', description: 'List MCP resources', parameters: {} })) }",
    } }],
    compositions: { standard: [{ moduleName: '@deepseek-ai/dsh-tool-mcp', baseUrl: 'file:///profile/preset.yml', useHostBase: true }] },
    bundles: [{ name: '@deepseek-ai/dsh-tool-mcp', availability: 'installation', installed: true }],
  })
  const before = (await (await post({ action: 'state', presetId: 'standard' })).json()).tools
  assert.equal(before.some(tool => tool.name === 'list_mcp_resources'), false)
  addMcpSchema({ name: 'list_mcp_resources', description: 'List MCP resources', parameters: {} }, ['standard'])
  const resourceTool = (await (await post({ action: 'state', presetId: 'standard' })).json()).tools.find(tool => tool.name === 'list_mcp_resources')
  assert.deepEqual([resourceTool.group, resourceTool.provider, resourceTool.sourceEvidence],
    ['builtin', '@deepseek-ai/dsh-tool-mcp', 'package-declaration'])
})

test('Connector tools stay plugins and package evidence conflicting with an MCP proxy name stays unknown', async t => {
  const { post, addMcpSchema } = await runtime(t, {
    packages: [{ name: '@acme/mcp-connector', moduleName: '@acme/mcp-connector', files: {
      'src/index.js': [
        "export function apply(ctx) {",
        "  ctx.tools.register(defineTool({ name: 'mcp_connector_list_connections', description: 'List connections', parameters: {} }))",
        "  ctx.tools.register(defineTool({ name: 'mcp__docs__search', description: 'Search docs', parameters: {} }))",
        "}",
      ].join('\n'),
    } }],
    compositions: { standard: [{ moduleName: '@acme/mcp-connector', baseUrl: 'file:///profile/preset.yml', useHostBase: true }] },
    bundles: [{ name: '@acme/mcp-connector', availability: 'profile', installed: true }],
  })
  addMcpSchema({ name: 'mcp_connector_list_connections', description: 'List connections', parameters: {} }, ['standard'])
  addMcpSchema({ name: 'mcp__docs__search', description: 'Search docs', parameters: {} }, ['standard'])

  const state = await (await post({ action: 'state', presetId: 'standard' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))

  assert.deepEqual([byName.get('mcp_connector_list_connections').group,
    byName.get('mcp_connector_list_connections').provider,
    byName.get('mcp_connector_list_connections').sourceEvidence],
  ['plugin', '@acme/mcp-connector', 'package-declaration'])
  assert.deepEqual([byName.get('mcp__docs__search').group,
    byName.get('mcp__docs__search').provider,
    byName.get('mcp__docs__search').sourceEvidence], ['unknown', '来源未知', 'unknown'])
  assert.deepEqual([...byName.keys()].sort(),
    ['mcp_connector_list_connections', 'mcp__docs__search', 'observe', 'read'].sort())
  assert.equal(state.budget.count, 4, 'source attribution leaves the requestable tool set unchanged')
})

test('an uninstalled profile catalog bundle does not provide source evidence', async t => {
  const { post } = await runtime(t, {
    packages: [{ name: '@deepseek-ai/dsh-tool-read', moduleName: '@deepseek-ai/dsh-tool-read', files: {
      'src/index.js': "export function apply(ctx) { ctx.tools.register(defineTool({ name: 'read', description: 'Read', parameters: {} })) }",
    } }],
    compositions: { standard: [{ moduleName: '@deepseek-ai/dsh-tool-read', baseUrl: 'file:///profile/preset.yml', useHostBase: true }] },
    bundles: [{ name: '@deepseek-ai/dsh-tool-read', availability: 'profile', installed: false }],
  })
  const read = (await (await post({ action: 'state', presetId: 'standard' })).json()).tools.find(tool => tool.name === 'read')
  assert.deepEqual([read.group, read.provider, read.sourceEvidence], ['unknown', '来源未知', 'unknown'])
})

test('tools outside the selected preset are omitted and cannot be saved as enabled', async t => {
  const { post } = await runtime(t)
  const initialResponse = await post({ action: 'state', presetId: 'standard' })
  const initial = await initialResponse.json()
  assert.equal(initial.tools.some(tool => tool.name === 'mcp__docs__search'), false)

  const saveResponse = await post({ action: 'save', presetId: 'standard', draft: {
    disabledTools: [], enabledTools: ['mcp__docs__search'], disabledSkills: [], enabledSkills: [],
  } })
  assert.equal(saveResponse.status, 200)
  const saved = await saveResponse.json()
  assert.deepEqual(saved.policy.enabledTools, [])
  const afterResponse = await post({ action: 'state', presetId: 'standard' })
  const after = await afterResponse.json()
  assert.equal(after.tools.some(tool => tool.name === 'mcp__docs__search'), false)
})

test('the MCP catalog counts deferred declarations and withholds switches for host-managed tools', async t => {
  const { post } = await runtime(t)
  const response = await post({ action: 'state', presetId: 'cordis' })
  assert.equal(response.status, 200)
  const state = await response.json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))

  assert.equal(byName.get('mcp__docs__search').source, 'docs')
  assert.equal(byName.get('mcp__docs__search').sourceEvidence, 'mcp-name')
  assert.equal(byName.get('mcp__docs__lookup').source, 'docs')
  assert.equal(byName.get('mcp__docs__search').available, true)
  assert.equal(byName.get('mcp__docs__lookup').available, true)
  assert.equal(byName.get('mcp__gated__snapshot').available, false)
  assert.equal(byName.get('mcp__gated__snapshot').enabled, false)
  assert.equal(byName.get('mcp__gated__snapshot').loaded, true)
  assert.equal(byName.get('mcp__gated__snapshot').requestState, 'excluded')
  assert.equal(byName.get('mcp__gated__snapshot').requestable, false)
  assert.equal(byName.get('mcp__deferred__search').available, false)
  assert.equal(byName.get('mcp__deferred__search').enabled, true)
  assert.equal(state.budget.categoryCounts.mcp, 3)
})

test('PTC budgets count unique SDK tools separately from the fixed run_code request entry', async t => {
  const { post } = await runtime(t)
  const initial = await (await post({ action: 'state', presetId: 'ptc' })).json()
  assert.equal(initial.budget.count, 3)
  assert.deepEqual(initial.budget.categoryCounts, { tool: 1, mcp: 1, skill: 0, runCode: 1 })

  const disabled = await (await post({ action: 'state', presetId: 'ptc', draft: {
    disabledTools: ['bash', 'mcp__docs__search'], enabledTools: [], disabledSkills: [], enabledSkills: [],
  } })).json()
  assert.equal(disabled.budget.count, 1, 'only run_code remains in the actual request after both SDK tools are turned off')
  assert.deepEqual(disabled.budget.categoryCounts, { tool: 0, mcp: 0, skill: 0, runCode: 1 })
  assert.ok(disabled.budget.breakdown.some(row => row.key === 'run-code'))
  assert.equal(disabled.budget.breakdown.some(row => row.key.startsWith('ptc-') && row.key !== 'ptc-shared' && row.tokens > 0), false)
})

test('PTC SDK includes tool_list only for an active ordinary on-demand group', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { ptc: { disabled: [], groups: [{ name: 'helpers', patterns: ['helper_*'] }] } } },
    presetTools: { ptc: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'ptc' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_list').requestState, 'included')
  assert.deepEqual([byName.get('tool_list').group, byName.get('tool_list').provider, byName.get('tool_list').sourceEvidence],
    ['plugin', 'dsh-tool-manager', 'package-declaration'])
  assert.equal(byName.get('tool_find').requestState, 'excluded')
  assert.equal(byName.get('helper_read').requestState, 'excluded')
  assert.deepEqual(state.budget.categoryCounts, { tool: 2, mcp: 1, skill: 0, runCode: 1 })
  assert.ok(state.budget.breakdown.find(row => row.key === 'ptc-plugin-tools')?.tokens > 0,
    'tool_list keeps tool-manager plugin attribution in the SDK token breakdown')
})

test('PTC SDK includes tool_find for MCP on-demand mode as a tool-manager plugin capability', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { ptc: { mode: 'mcp', disabled: [], groups: [{ name: 'helpers', patterns: ['helper_*'] }] } } },
    presetTools: { ptc: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'ptc' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_find').requestState, 'included')
  assert.deepEqual([byName.get('tool_find').group, byName.get('tool_find').provider, byName.get('tool_find').sourceEvidence],
    ['plugin', 'dsh-tool-manager', 'package-declaration'])
  assert.equal(byName.get('tool_list').requestState, 'excluded')
  assert.equal(byName.get('helper_read').requestState, 'excluded')
  assert.deepEqual(state.budget.categoryCounts, { tool: 2, mcp: 1, skill: 0, runCode: 1 })
  assert.ok(state.budget.breakdown.find(row => row.key === 'ptc-plugin-tools')?.tokens > 0,
    'tool_find keeps tool-manager plugin attribution in the SDK token breakdown')
})

test('a dsh-tool-manager 1.7.0 compat host keeps the PTC SDK budget on the registry path', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerCompatPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { ptc: { disabled: [], groups: [{ name: 'helpers', patterns: ['helper_*'] }] } } },
    presetTools: { ptc: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
    compatTools: true,
  })

  const state = await (await post({ action: 'state', presetId: 'ptc' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_list').requestState, 'included',
    '1.7.0 is a verified manager version, so its tools stay managed instead of conditional')
  assert.deepEqual(state.budget.categoryCounts, { tool: 2, mcp: 1, skill: 0, runCode: 1 })
  assert.ok(state.budget.breakdown.find(row => row.key === 'ptc-plugin-tools')?.tokens > 0,
    'compat definitions()/selectExecutor() must not reroute the preview into the executor path')
})

test('the MCP catalog revision and rows refresh after DSH registry changes', async t => {
  const { post, addMcpSchema, removeMcpSchema } = await runtime(t)
  const beforeRevision = await (await post({ action: 'catalog-revision' })).json()
  const before = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(before.tools.some(tool => tool.name === 'mcp__calendar__events'), false)

  addMcpSchema({ name: 'mcp__calendar__events', description: 'List calendar events', parameters: {} })
  const afterRevision = await (await post({ action: 'catalog-revision' })).json()
  assert.ok(afterRevision.revision > beforeRevision.revision)
  const draft = { disabledTools: ['read'], enabledTools: [], disabledSkills: [], enabledSkills: [] }
  const after = await (await post({ action: 'state', presetId: 'standard', draft })).json()
  const mounted = after.tools.find(tool => tool.name === 'mcp__calendar__events')
  assert.equal(mounted.available, true)
  assert.equal(mounted.defaultEnabled, true)
  assert.equal(mounted.enabled, true, 'a newly registered MCP schema follows the target preset default capability set')
  assert.equal(after.tools.find(tool => tool.name === 'read').enabled, false, 'registry refresh preserves the current unsaved switch draft')

  removeMcpSchema('mcp__calendar__events')
  const removed = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(removed.tools.some(tool => tool.name === 'mcp__calendar__events'), false)
})

test('a schema registered only in another preset stays outside the selected catalog', async t => {
  const { post, addMcpSchema } = await runtime(t)
  addMcpSchema({ name: 'mcp__calendar__events', description: 'List calendar events', parameters: {} }, ['cordis'])

  const standard = await (await post({ action: 'state', presetId: 'standard' })).json()
  assert.equal(standard.tools.some(tool => tool.name === 'mcp__calendar__events'), false)
})

test('the minimal native budget excludes tool-manager discovery tools with no active on-demand groups', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { disabled: [], groups: [] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(state.budget.count, 1)
  assert.equal(byName.get('tool_list').requestable, false)
  assert.equal(byName.get('tool_find').requestable, false)
  assert.deepEqual([byName.get('tool_list').requestState, byName.get('tool_find').requestState], ['excluded', 'excluded'])
})

test('the native budget applies tool-manager settings normalization to whitespace-padded values', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: {
      disabled: ['  globally_disabled  '],
      groups: [
        null,
        { name: '  helpers  ', patterns: [' helper_* '], loading: 'always', disabled: [' helper_read '] },
        { name: 'helpers', patterns: [' other_* '], loading: 'off' },
        { id: ' dynamic   helpers ', patterns: [' dynamic_* '], loading: 'unknown' },
        { name: '   ', patterns: ['blank_*'] },
        { name: 'invalid-arrays', patterns: 'dynamic_*', disabled: 'dynamic_read' },
      ],
    } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
      { name: 'helper_write', description: 'Write helper data', parameters: {} },
      { name: 'other_read', description: 'Read another group', parameters: {} },
      { name: 'dynamic_read', description: 'Read dynamic data', parameters: {} },
      { name: 'globally_disabled', description: 'Disabled globally', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.deepEqual(Object.fromEntries(['tool_list', 'helper_read', 'helper_write', 'other_read', 'dynamic_read', 'globally_disabled']
    .map(name => [name, byName.get(name).requestState])), {
    tool_list: 'included', helper_read: 'excluded', helper_write: 'included', other_read: 'included',
    dynamic_read: 'excluded', globally_disabled: 'excluded',
  })
  assert.equal(byName.get('tool_find').requestState, 'excluded')
  assert.equal(state.budget.count, 4, 'normalized groups leave todo_write, tool_list, helper_write, and other_read declared')
})

test('discovery-like names do not activate tool-manager rules without package evidence', async t => {
  const { post } = await runtime(t, {
    presetTools: { minimal: [
      { name: 'tool_list', description: 'A custom list tool', parameters: {} },
      { name: 'tool_find', description: 'A custom search tool', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.deepEqual([byName.get('tool_list').requestState, byName.get('tool_find').requestState], ['included', 'included'])
  assert.deepEqual([byName.get('tool_list').group, byName.get('tool_find').group], ['unknown', 'unknown'])
})

test('an unresolved or running review session cannot change the new-session budget', async t => {
  const { post, setAgent, scopes } = await runtime(t)
  const sessionId = 'session-12345678'
  setAgent(sessionId, {
    id: sessionId,
    ctx: scopes.get('minimal'),
    model: { current: () => ({ provider: 'fixture', model: 'fixture' }) },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal', sessionId })).json()
  const unselected = await (await post({ action: 'state', presetId: 'minimal' })).json()
  assert.deepEqual(state.tools, unselected.tools)
  assert.deepEqual(state.budget, unselected.budget)
  assert.equal(state.budget.count, 1)
})

test('an existing agent tool set cannot override the first-step tool-manager policy', async t => {
  const { post, setAgent, scopes } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { disabled: [], groups: [] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
    ] },
    resolveTools: async ({ agent }, definitions) => {
      const admitted = new Map(definitions.get('minimal')
        .filter(tool => tool.name !== 'tool_find').map(tool => [tool.name, tool]))
      return { view: scope => scope === agent ? admitted : new Map(), dispose() {} }
    },
  })
  const sessionId = 'session-12345678'
  setAgent(sessionId, {
    id: sessionId,
    ctx: scopes.get('minimal'),
    model: { current: () => ({ provider: 'fixture', model: 'fixture' }) },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal', sessionId })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_list').requestState, 'excluded')
  assert.equal(byName.get('tool_list').available, false)
  assert.equal(byName.get('tool_find').requestState, 'excluded')
  assert.equal(state.budget.count, 1)
})

test('ordinary on-demand groups expose tool_list and keep tool_find out of the native request', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { disabled: [], groups: [{ name: 'helpers', patterns: ['helper_*'] }] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_list').requestState, 'included')
  assert.deepEqual([byName.get('tool_list').group, byName.get('tool_list').provider, byName.get('tool_list').sourceEvidence],
    ['plugin', 'dsh-tool-manager', 'package-declaration'])
  assert.equal(byName.get('tool_find').requestState, 'excluded')
  assert.equal(byName.get('helper_read').requestState, 'excluded')
  assert.equal(state.budget.count, 2, 'todo_write and tool_list are declared in the initial native request')
})

test('MCP on-demand groups expose tool_find as a plugin discovery tool, not an MCP service tool', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { mode: 'mcp', disabled: [], groups: [{ name: 'helpers', patterns: ['helper_*'] }] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_find').requestState, 'included')
  assert.deepEqual([byName.get('tool_find').group, byName.get('tool_find').provider, byName.get('tool_find').sourceEvidence],
    ['plugin', 'dsh-tool-manager', 'package-declaration'])
  assert.equal(byName.get('tool_list').requestState, 'excluded')
  assert.equal(byName.get('helper_read').onDemand, true)
  assert.match(byName.get('helper_read').reason, /tool_find/)
  assert.equal(byName.get('helper_read').requestState, 'excluded', 'on-demand MCP members are fetched through tool_find')
  assert.equal(state.budget.count, 2, 'todo_write and tool_find are declared in the initial native request')
})

test('the tool-manager disabled list removes discovery tools from the native budget', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { mode: 'mcp', disabled: ['tool_find'], groups: [] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const toolFind = state.tools.find(tool => tool.name === 'tool_find')
  assert.equal(toolFind.requestState, 'excluded')
  assert.equal(toolFind.group, 'plugin')
  assert.equal(state.budget.count, 1)
})

test('an explicitly disabled tool_list stays out of an active ordinary on-demand request', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: {
      disabled: ['tool_list'], groups: [{ name: 'helpers', patterns: ['helper_*'] }],
    } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.equal(byName.get('tool_list').requestState, 'excluded')
  assert.equal(byName.get('tool_list').requestable, false)
  assert.equal(byName.get('tool_list').available, false)
  assert.equal(state.budget.count, 1, 'only todo_write remains after tool_list is explicitly disabled')
})

test('a fully group-disabled on-demand set hides its member and does not keep tool_list active', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfig: { presets: { minimal: { disabled: [], groups: [
      { name: 'helpers', patterns: ['helper_*'], disabled: ['helper_read'] },
    ] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'helper_read', description: 'Read helper data', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.deepEqual([byName.get('tool_list').requestState, byName.get('helper_read').requestState], ['excluded', 'excluded'])
  assert.equal(state.budget.count, 1)
})

test('a manager discovery name with competing package evidence stays unknown without changing request gates', async t => {
  const competingPackage = {
    name: '@fixture/other-tools', moduleName: '@fixture/other-tools',
    files: { 'src/index.js': `export function apply(ctx) { ctx.tools.register({ name: 'tool_find', description: 'Other finder', parameters: {} }) }` },
  }
  const { post } = await runtime(t, {
    packages: [toolManagerPackage, competingPackage],
    plugins: [
      ...activeToolManager,
      { moduleName: '@fixture/other-tools', enabled: true, fiberPhase: 'active' },
    ],
    bundles: [
      ...installedToolManager,
      { name: '@fixture/other-tools', availability: 'profile', installed: true },
    ],
    toolManagerConfig: { presets: { minimal: { mode: 'mcp', disabled: [], groups: [] } } },
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const toolFind = state.tools.find(tool => tool.name === 'tool_find')
  assert.equal(toolFind.requestState, 'included', 'the verified manager policy still resolves the request gate')
  assert.deepEqual([toolFind.group, toolFind.provider, toolFind.sourceEvidence], ['unknown', '来源未知', 'unknown'])
})

test('an unreadable active tool-manager policy leaves its potentially affected native declarations conditional', async t => {
  const { post } = await runtime(t, {
    packages: [toolManagerPackage],
    plugins: activeToolManager, bundles: installedToolManager,
    toolManagerConfigText: '{',
    presetTools: { minimal: [
      { name: 'tool_list', description: 'Open a tool group', parameters: {} },
      { name: 'tool_find', description: 'Find a tool group', parameters: {} },
    ] },
  })

  const state = await (await post({ action: 'state', presetId: 'minimal' })).json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))
  assert.deepEqual([byName.get('todo_write').requestState, byName.get('tool_list').requestState, byName.get('tool_find').requestState],
    ['conditional', 'conditional', 'conditional'])
  assert.equal(state.budget.count, 0, 'uncertain declarations are not counted as a definite request budget')
})

test('readDefinitions prefers the registry surface over tool-manager compat projections', async t => {
  const { readDefinitions } = await import('../src/host.js')
  const native = { getAll: scope => scope.list, selectRoot: () => ({}) }
  // A dsh-tool-manager 1.7.0 host installs 0.2.x projections beside the new surface.
  const compat = {
    getAll: native.getAll, selectRoot: native.selectRoot,
    definitions: scope => scope.list.concat([{ name: 'stale_projection' }]),
    selectExecutor: () => undefined,
  }
  const scope = { list: [{ name: 'run_code' }] }
  assert.deepEqual(readDefinitions(compat, scope), scope.list)
  // A true 0.2.x host only exposes definitions().
  const legacy = { definitions: scope => scope.list, selectExecutor: () => undefined }
  assert.deepEqual(readDefinitions(legacy, scope), scope.list)
})
