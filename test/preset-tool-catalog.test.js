import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

async function runtime(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-capability-catalog-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })

  const presetIds = ['standard', 'ptc', 'minimal', 'cordis', 'custom']
  const scopes = new Map(presetIds.map(id => [id, { id }]))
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
  const internalOnly = { name: 'cordis_inspect', description: 'Inspect DSH internals', parameters: {} }
  let route
  const handlers = new Map()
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
    agentPresets: {
      defaultId: 'standard',
      list: async () => presetIds.map(id => ({ id })),
      acquireScope: async id => ({ key: scopes.get(id), async [Symbol.asyncDispose]() {} }),
    },
    workspaceRegistry: { list: () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    llm: { listProviders: () => [] },
    connection: { fetch: { register: entry => { route = entry.fetch } } },
    logger: { warn() {}, debug() {} },
    on: (event, handler) => handlers.set(event, handler),
    effect: create => create(),
    systemPrompt: {
      async assemble({ scope, toolStep }) {
        const sections = scope.id === 'ptc'
          ? [{ name: 'tools:sdk', text: sdkText(definitions.get('ptc').filter(tool => tool.name !== 'run_code' && toolStep.declares(tool))), interpolate: false }]
          : []
        return { sections, contexts: [], variables: {}, tools: toolStep.declarations }
      },
    },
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
  return { post, addMcpSchema, removeMcpSchema, handlers, home }
}

test('Windows MCP first-request budget follows the fresh-session exposure setting without offering permanent switches', async t => {
  const { post, home } = await runtime(t)
  for (const [plugin, expected, count] of [
    [{}, [], 3],
    [{ defaultGrant: true }, ['windows_desktop'], 3],
    [{ defaultGrant: true, lazyTools: false }, ['mcp__windows__Snapshot'], 4],
  ]) {
    await writeFile(join(home, 'dsh-windows-mcp.settings.json'), JSON.stringify({ plugin }))
    const response = await post({ action: 'state', presetId: 'cordis' })
    assert.equal(response.status, 200)
    const state = await response.json()
    const windowsTools = state.tools.filter(tool => ['windows_desktop', 'mcp__windows__Snapshot'].includes(tool.name))
    assert.deepEqual(windowsTools.filter(tool => tool.defaultEnabled).map(tool => tool.name), expected)
    assert.ok(windowsTools.every(tool => !tool.available))
    assert.equal(state.budget.categoryCounts.mcp, count)
  }
})

test('the catalog uses scoped Agent tools for builtin and registered custom presets', async t => {
  const { post } = await runtime(t)
  const response = await post({ action: 'state', presetId: 'standard' })
  assert.equal(response.status, 200)
  const { tools } = await response.json()

  assert.equal(tools.some(tool => tool.name === 'cordis_inspect'), false)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  assert.deepEqual([byName.get('read').group, byName.get('read').source], ['builtin', '内置工具'])
  assert.deepEqual([byName.get('observe').group, byName.get('observe').source], ['plugin', 'context-tools'])
  assert.deepEqual([byName.get('mcp__docs__search').group, byName.get('mcp__docs__search').source], ['mcp', 'docs'])
  assert.deepEqual([byName.get('third_party').group, byName.get('third_party').source], ['unknown', '来源未知'])
  assert.equal(byName.get('mcp__docs__search').reason, '当前预设无法单独挂载此工具')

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

test('a tool outside the preset range is unavailable and cannot be saved as enabled', async t => {
  const { post } = await runtime(t)
  const initialResponse = await post({ action: 'state', presetId: 'standard' })
  const initial = await initialResponse.json()
  const outside = initial.tools.find(tool => tool.name === 'mcp__docs__search')
  assert.equal(outside.available, false)
  assert.equal(outside.enabled, false)

  const saveResponse = await post({ action: 'save', presetId: 'standard', draft: {
    disabledTools: [], enabledTools: ['mcp__docs__search'], disabledSkills: [], enabledSkills: [],
  } })
  assert.equal(saveResponse.status, 200)
  const saved = await saveResponse.json()
  assert.deepEqual(saved.policy.enabledTools, [])
  const afterResponse = await post({ action: 'state', presetId: 'standard' })
  const after = await afterResponse.json()
  assert.equal(after.tools.find(tool => tool.name === 'mcp__docs__search').available, false)
  assert.equal(after.tools.find(tool => tool.name === 'mcp__docs__search').enabled, false)
})

test('the MCP catalog counts deferred declarations and withholds switches for host-managed tools', async t => {
  const { post } = await runtime(t)
  const response = await post({ action: 'state', presetId: 'cordis' })
  assert.equal(response.status, 200)
  const state = await response.json()
  const byName = new Map(state.tools.map(tool => [tool.name, tool]))

  assert.equal(byName.get('mcp__docs__search').source, 'docs')
  assert.equal(byName.get('mcp__docs__lookup').source, 'docs')
  assert.equal(byName.get('mcp__docs__search').available, true)
  assert.equal(byName.get('mcp__docs__lookup').available, true)
  assert.equal(byName.get('mcp__gated__snapshot').available, false)
  assert.equal(byName.get('mcp__gated__snapshot').enabled, false)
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

test('a schema registered only in another preset stays outside this preset switch range', async t => {
  const { post, addMcpSchema } = await runtime(t)
  addMcpSchema({ name: 'mcp__calendar__events', description: 'List calendar events', parameters: {} }, ['cordis'])

  const standard = await (await post({ action: 'state', presetId: 'standard' })).json()
  const schema = standard.tools.find(tool => tool.name === 'mcp__calendar__events')
  assert.ok(schema)
  assert.equal(schema.group, 'mcp')
  assert.equal(schema.available, false)
  assert.equal(schema.enabled, false)
})
