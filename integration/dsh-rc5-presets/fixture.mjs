import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { applyScopedToolVisibility } from '../../src/host.js'

const here = dirname(fileURLToPath(import.meta.url))
const home = await mkdtemp(resolve(here, '.tmp-dsh-rc5-presets-'))
const workspace = await mkdtemp(join(tmpdir(), 'dsh-rc5-agent-workspace-'))
process.env.DSH_HOME = home
const config = resolve(home, 'cordis.yml')
await writeFile(config, '[]\n', 'utf8')
const mcpControlFile = resolve(home, 'mcp-control.json')
const mcpCallsFile = resolve(home, 'mcp-calls.txt')
await writeFile(mcpControlFile, '{}\n', 'utf8')
await writeFile(mcpCallsFile, '', 'utf8')
const mcpServerPath = resolve(here, '../dsh-rc5/mcp-stdio-fixture.mjs')
const mcpPlugin = () => ({
  id: 'fixture-mcp',
  name: '@deepseek-ai/dsh-mcp-client',
  config: {
    serverName: 'fixture_docs',
    transport: 'stdio',
    command: process.execPath,
    args: [mcpServerPath],
    env: { MCP_FIXTURE_CONTROL_FILE: mcpControlFile, MCP_FIXTURE_CALLS_FILE: mcpCallsFile },
    cwd: here,
    toolCallTimeoutMs: 5000,
    startupTimeoutMs: 8000,
    closeTimeoutMs: 2000,
    expandTemplates: false,
    failOnStartupError: true,
    reconnect: { enabled: false, initialDelayMs: 50, maxDelayMs: 100, maxAttempts: 1 },
  },
})
globalThis.__dshPresetFixtureCalls = []
await writeFile(resolve(home, 'fixture-tools.mjs'), `
const output = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
  render: () => [],
}
export const name = 'fixture-tools'
export const inject = ['tools']
export function apply(ctx) {
  for (const name of ['fixture_enabled', 'fixture_disabled']) {
    ctx.tools.register({
      name,
      description: 'Deterministic rc.5 preset fixture tool.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      execute: async () => {
        globalThis.__dshPresetFixtureCalls.push(name)
        return { ok: true }
      },
    })
  }
}
`, 'utf8')
const basePatch = loadOverlayPatches('fixture', resolve(here, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml'))
const webPatch = loadOverlayPatches('fixture', resolve(here, 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml'))
const presetLayers = ['standard', 'ptc', 'minimal', 'cordis'].map(name => ({
  name,
  patches: loadOverlayPatches('fixture', resolve(here, `node_modules/@deepseek-ai/dsh-web-app/presets/${name}.patch.yml`)),
}))
for (const { name, patches } of presetLayers) {
  const declaration = patches.flatMap(patch => patch.insert ?? []).find(row => row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id === name)
  assert.ok(declaration, `${name}: shipped patch contains its real preset declaration`)
  declaration.config.plugins.push({ id: 'fixture-tools', name: './fixture-tools.mjs' }, mcpPlugin())
}
const presets = presetLayers.flatMap(({ patches }) => patches)
presets.push({ insert: [{
  id: 'preset-fixture-custom',
  name: '@deepseek-ai/dsh-agent-preset',
  config: {
    id: 'custom',
    order: 5,
    plugins: [{ id: 'fixture-tools', name: './fixture-tools.mjs' }, mcpPlugin()],
  },
}] })
const transportOnly = [
  { id: 'webserver', disabled: true },
  { id: 'web-runtime', disabled: true },
  { id: 'connection', disabled: true },
]
let ctx
let disposeAdapter
const handles = []
const capturedRequests = []
const policies = new Map()
const expectedExecutions = []
let expectedAgentRequests = 0

class FixtureAdapter extends LlmAdapter {
  async *stream(options) {
    capturedRequests.push({
      provider: options.provider,
      model: options.model,
      messages: structuredClone(options.messages),
      tools: structuredClone(options.tools ?? []),
    })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function assertCapturedRequest(presetId, request, turn) {
  assert.equal(request.provider, 'fixture', `${presetId} turn ${turn}: provider route is captured`)
  assert.equal(request.model, 'fixture', `${presetId} turn ${turn}: selected model is captured`)
  const names = request.tools.map(tool => tool.name)
  if (presetId === 'ptc') {
    assert.deepEqual(names, ['run_code'], `${presetId} turn ${turn}: the actual request exposes only run_code`)
    const messageText = JSON.stringify(request.messages)
    assert.ok(messageText.includes('fixture_enabled'), `${presetId} turn ${turn}: actual request messages declare the enabled PTC SDK binding`)
    assert.ok(!messageText.includes('fixture_disabled'), `${presetId} turn ${turn}: actual request messages omit the disabled PTC SDK binding`)
    assert.ok(messageText.includes('mcp__fixture_docs__search'), `${presetId} turn ${turn}: actual request messages declare the enabled stdio MCP SDK binding`)
    assert.ok(!messageText.includes('mcp__fixture_docs__lookup'), `${presetId} turn ${turn}: actual request messages omit the disabled stdio MCP SDK binding`)
  } else {
    assert.ok(names.includes('fixture_enabled'), `${presetId} turn ${turn}: actual request declares the enabled tool`)
    assert.ok(!names.includes('fixture_disabled'), `${presetId} turn ${turn}: actual request omits the disabled tool`)
    assert.ok(names.includes('mcp__fixture_docs__search'), `${presetId} turn ${turn}: actual request declares the enabled stdio MCP schema`)
    assert.ok(!names.includes('mcp__fixture_docs__lookup'), `${presetId} turn ${turn}: actual request omits the disabled stdio MCP schema`)
  }
}

const isAgentRequest = request => request.tools.some(tool => tool.name === 'run_code' || tool.name === 'fixture_enabled' || tool.name === 'mcp__fixture_docs__search')

try {
  ctx = await boot('fixture', config, [...basePatch, ...webPatch, ...transportOnly, ...presets], undefined, pathToFileURL(here + '/').href)
  disposeAdapter = ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
  assert.ok(ctx.agentPresets, 'the rc.5 preset registry plugin is mounted')
  const presetRows = await ctx.agentPresets.list()
  const ids = presetRows.map(preset => preset.id).sort()
  assert.deepEqual(ids, ['cordis', 'custom', 'minimal', 'ptc', 'standard'])
  const restore = applyScopedToolVisibility(ctx.tools, scope => policies.get(scope))
  try {
    for (const presetId of ids) {
      let agentScope
      const handle = await ctx.agents.create({
        sessionId: randomUUID(),
        meta: { cwd: workspace, agentPreset: presetId },
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async scope => {
          agentScope = scope
          await ctx.agentPresets.mount(scope, presetId)
        },
      })
      handles.push(handle)
      const agent = handle.agent
      assert.equal(ctx.agentPresets.composedPreset(agent.ctx), presetId, `${presetId}: the actual Agent joined this registry composition`)
      policies.set(agent, { disabledTools: ['fixture_disabled', 'mcp__fixture_docs__lookup'] })
      const firstTurnStart = capturedRequests.length
      agent.followup({ content: [{ type: 'text', text: `Inspect ${presetId} request composition.` }], source: { kind: 'user' } })
      await agent.whenIdle()
      expectedAgentRequests += 1
      const firstTurnAgentRequests = capturedRequests.slice(firstTurnStart).filter(isAgentRequest)
      assert.equal(firstTurnAgentRequests.length, 1, `${presetId}: first followup produces exactly one tool-bearing Agent request`)
      assert.equal(capturedRequests.filter(isAgentRequest).length, expectedAgentRequests, `${presetId}: captured first requests reach ${expectedAgentRequests} across the preset Agents exercised so far`)
      assertCapturedRequest(presetId, firstTurnAgentRequests[0], 1)
      const secondTurnStart = capturedRequests.length
      agent.followup({ content: [{ type: 'text', text: `Check ${presetId} request composition again.` }], source: { kind: 'user' } })
      await agent.whenIdle()
      expectedAgentRequests += 1
      const secondTurnAgentRequests = capturedRequests.slice(secondTurnStart).filter(isAgentRequest)
      assert.equal(secondTurnAgentRequests.length, 1, `${presetId}: second followup produces exactly one tool-bearing Agent request`)
      assert.equal(capturedRequests.filter(isAgentRequest).length, expectedAgentRequests, `${presetId}: captured requests reach ${expectedAgentRequests} across the preset Agents exercised so far`)
      assertCapturedRequest(presetId, secondTurnAgentRequests[0], 2)
      const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
      try {
        assert.ok(ctx.tools.executable('fixture_enabled', agent, toolSet), `${presetId}: ON tool resolves at the execution lookup`)
        assert.equal(ctx.tools.executable('fixture_disabled', agent, toolSet), undefined, `${presetId}: OFF tool is unavailable at the execution lookup`)
        assert.ok(ctx.tools.executable('mcp__fixture_docs__search', agent, toolSet), `${presetId}: ON stdio MCP schema resolves for this Agent`)
        assert.equal(ctx.tools.executable('mcp__fixture_docs__lookup', agent, toolSet), undefined, `${presetId}: OFF stdio MCP schema is unavailable at this Agent's execution lookup`)
        const assembly = await ctx.systemPrompt.assemble({ scope: agent, toolSet })
        const execute = (name, args = {}) => ctx.tools.execute({
          calls: [{ id: `fixture-${presetId}-${name}-${randomUUID()}`, name, arguments: JSON.stringify(args) }],
          signal: new AbortController().signal,
          agent,
          toolSet,
        })
        await writeFile(mcpCallsFile, '', 'utf8')
        if (presetId === 'ptc') {
          assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'], `${presetId}: request transports tool calls through run_code`)
          const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
          assert.ok(sdk.includes('fixture_enabled'), `${presetId}: PTC SDK declares the enabled tool`)
          assert.ok(!sdk.includes('fixture_disabled'), `${presetId}: PTC SDK omits the disabled tool`)
          const enabled = await execute('run_code', { code: 'return await tools.fixture_enabled({})', description: 'Call enabled fixture tool' })
          assert.equal(enabled.results[0].result.isError, false, `${presetId}: actual PTC executor runs the ON tool via run_code`)
          expectedExecutions.push('fixture_enabled')
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: only the ON PTC binding reached its tool body`)
          const disabled = await execute('run_code', { code: 'return await tools.fixture_disabled({})', description: 'Attempt disabled fixture tool' })
          assert.equal(disabled.results[0].result.isError, true, `${presetId}: actual PTC executor rejects an OFF SDK binding`)
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: the OFF PTC binding never reached its tool body`)
          const enabledMcp = await execute('run_code', { code: 'return await tools.mcp__fixture_docs__search({})', description: 'Call enabled stdio MCP tool' })
          assert.equal(enabledMcp.results[0].result.isError, false, `${presetId}: actual PTC executor calls the enabled stdio MCP tool`)
          const disabledMcp = await execute('run_code', { code: 'return await tools.mcp__fixture_docs__lookup({})', description: 'Attempt disabled stdio MCP tool' })
          assert.equal(disabledMcp.results[0].result.isError, true, `${presetId}: actual PTC executor rejects the disabled stdio MCP binding`)
        } else {
          assert.ok(assembly.tools.some(tool => tool.name === 'fixture_enabled'), `${presetId}: request declares the enabled tool`)
          assert.ok(!assembly.tools.some(tool => tool.name === 'fixture_disabled'), `${presetId}: request omits the disabled tool`)
          const enabled = await execute('fixture_enabled')
          assert.equal(enabled.results[0].result.isError, false, `${presetId}: actual native executor runs the ON tool`)
          expectedExecutions.push('fixture_enabled')
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: only the ON native tool reached its body`)
          const disabled = await execute('fixture_disabled')
          assert.equal(disabled.results[0].result.isError, true, `${presetId}: actual native executor denies the OFF tool`)
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: the OFF native tool never reached its body`)
          const enabledMcp = await execute('mcp__fixture_docs__search')
          assert.equal(enabledMcp.results[0].result.isError, false, `${presetId}: actual native executor calls the enabled stdio MCP tool`)
          assert.match(JSON.stringify(enabledMcp.results[0].result), /called:search/, `${presetId}: ON MCP execution reaches the real stdio server`)
          const disabledMcp = await execute('mcp__fixture_docs__lookup')
          assert.equal(disabledMcp.results[0].result.isError, true, `${presetId}: actual native executor denies the OFF stdio MCP tool`)
        }
        const mcpCalls = await readFile(mcpCallsFile, 'utf8')
        assert.match(mcpCalls, /search\n/, `${presetId}: the enabled MCP execution reaches the stdio server`)
        assert.doesNotMatch(mcpCalls, /lookup/, `${presetId}: the disabled MCP execution never reaches the stdio server`)
      } finally {
        toolSet.dispose()
      }
    }
  } finally {
    restore()
  }
  assert.equal(expectedAgentRequests, ids.length * 2, 'each of the four shipped presets and custom composition captured first and subsequent Agent requests')
  assert.equal(capturedRequests.filter(isAgentRequest).length, ids.length * 2, 'exactly ten tool-bearing Agent requests were captured')
  console.log(`rc.5 real preset Agent request + execution composition passed for ${ids.length} presets (${expectedAgentRequests} Agent requests):`, ids.join(', '))
} finally {
  for (const handle of handles.reverse()) await handle.dispose()
  disposeAdapter?.()
  await ctx?.fiber.dispose()
  await rm(workspace, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
}


