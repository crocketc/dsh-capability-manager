import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
      { name: 'read', description: 'Read a file', parameters: {} },
      { name: 'observe', description: 'Observe context', parameters: {}, source: { kind: 'plugin', plugin: 'context-tools' } },
    ]],
    ['ptc', [{ name: 'bash', description: 'Run a command', parameters: {} }]],
    ['minimal', [{ name: 'todo_write', description: 'Update tasks', parameters: {} }]],
    ['cordis', [
      { name: 'mcp__docs__search', description: 'Search docs', parameters: {} },
      { name: 'third_party', description: 'A callable tool', parameters: {} },
    ]],
    ['custom', [{ name: 'custom_plugin_tool', description: 'A custom tool', parameters: {}, plugin: 'custom-tools' }]],
  ])
  const internalOnly = { name: 'cordis_inspect', description: 'Inspect DSH internals', parameters: {} }
  let route
  const handlers = new Map()
  const ctx = {
    tools: {
      getAll(scope) { return scope ? definitions.get(scope.id) ?? [] : [...definitions.values()].flat().concat(internalOnly) },
      selectRoot() { return { sections: [] } },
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
      async assemble({ toolStep }) {
        return { sections: [], contexts: [], variables: {}, tools: toolStep.declarations }
      },
    },
  }
  await apply(ctx)
  return body => route(new Request('http://localhost/api/dsh-capability-manager', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-capability-manager': '1' },
      body: JSON.stringify(body),
    }))
}

test('the catalog uses scoped Agent tools for builtin and registered custom presets', async t => {
  const post = await runtime(t)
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
  const post = await runtime(t)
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
