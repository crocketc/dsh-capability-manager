import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { applyScopedToolVisibility, canManageTool } from '../../src/host.js'

const presets = [
  ['standard', ['bash', 'read_file']],
  ['ptc', ['search_files', 'read_file']],
  ['minimal', ['working_directory', 'read_file']],
  ['cordis', ['write_file', 'read_image']],
  ['custom', ['custom_alpha', 'custom_beta']],
]
const mcpNames = ['mcp__fixture_docs__search', 'mcp__fixture_docs__lookup']
const waitFor = async (predicate, message) => {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail(message)
}
const run = async (preset, names) => {
  const root = new Context()
  const promptFiber = await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
  const toolsFiber = await root.plugin(ToolRuntime)
  const agent = { session: { id: `session-${preset}`, append: () => 1 }, ctx: root }
  const invoked = []
  let registryChanges = 0
  root.on('tools/change', () => { registryChanges++ })
  const definition = (name, description) => ({
    name,
    description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, render: () => [] },
    execute: async () => { invoked.push(name); return { ok: true } },
  })
  for (const name of names) {
    root.tools.register(definition(name, `${preset}:${name}`))
  }

  const mcpHome = await mkdtemp(join(tmpdir(), 'dsh-capability-mcp-stdio-'))
  const controlFile = join(mcpHome, 'control.json')
  const callsFile = join(mcpHome, 'calls.txt')
  await writeFile(controlFile, '{}')
  await writeFile(callsFile, '')
  const mcpFiber = await root.plugin(McpClient, {
    transport: 'stdio', serverName: 'fixture_docs',
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-stdio-fixture.mjs', import.meta.url))],
    env: { MCP_FIXTURE_CONTROL_FILE: controlFile, MCP_FIXTURE_CALLS_FILE: callsFile },
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    toolCallTimeoutMs: 5000, startupTimeoutMs: 8000, closeTimeoutMs: 2000,
    expandTemplates: false, failOnStartupError: true,
    reconnect: { enabled: false, initialDelayMs: 50, maxDelayMs: 100, maxAttempts: 1 },
  })
  await waitFor(() => mcpNames.every(name => root.tools.get(name, agent)), `${preset}: stdio MCP connection registers both schemas`)
  const gatedMcp = definition('mcp__fixture_gate__snapshot', 'Gated MCP schema')
  const deferredMcp = { ...definition('mcp__fixture_late__search', 'Deferred MCP schema'), deferLoading: true }
  root.tools.register(gatedMcp, { when: () => true })
  root.tools.register(deferredMcp)
  const hostManagedNames = [gatedMcp, deferredMcp]
    .filter(definition => !canManageTool(definition, root.tools.view(agent).registrations.get(definition.name), false))
    .map(definition => definition.name)
  assert.deepEqual(hostManagedNames.sort(), [gatedMcp.name, deferredMcp.name].sort(), `${preset}: gated/deferred MCP tools fail the always-mounted check`)
  const runtime = {
    language: 'typescript', isolation: 'fixture', programFormat: 'function-body',
    resolve: request => ({ ...request, cwd: 'C:/fixture', timeoutMs: null }),
    async run(spec) {
      const functions = spec.bindings[0].functions
      const requested = [...spec.program.matchAll(/tools\.([A-Za-z0-9_]+)\s*\(/g)].map(match => match[1])
      for (const name of [names[0], mcpNames[0], ...hostManagedNames]) {
        assert.equal(Object.hasOwn(functions, name), true, `${preset}: ON schema ${name} is bound into PTC`)
      }
      for (const name of [names[1], mcpNames[1]]) {
        assert.equal(Object.hasOwn(functions, name), false, `${preset}: OFF or unsafe schema ${name} is absent from PTC bindings`)
      }
      for (const name of requested) {
        if (!Object.hasOwn(functions, name)) return { error: { kind: 'runtime', message: `Unknown tool ${name}` }, logs: [] }
      }
      let value
      for (const name of requested) value = await functions[name]({})
      return { value, logs: [] }
    },
  }
  const runtimeFiber = await root.plugin(ctx => {
    ctx.provide('ptcRuntime', runtime)
    ctx.provide('workingDirectory', { ensure: async () => 'C:/fixture' })
  })
  const ptc = preset === 'ptc' ? new PtcExecutor(root) : undefined
  const genericExecutor = {
    describe: definitions => ({ schemas: definitions.map(({ name, description, parameters }) => ({ name, description, parameters })), knownNames: definitions.map(item => item.name) }),
    execute: async () => ({ results: [], additionalContexts: [], concluded: false }),
  }
  root.tools.setExecutor(ptc ?? genericExecutor)
  const policies = new Map([[agent, { disabledTools: [names[1], mcpNames[1], ...hostManagedNames] }]])
  const restore = applyScopedToolVisibility(root.tools, scope => policies.get(scope))
  const toolSet = await root.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
  assert.deepEqual(Object.keys(toolSet).sort(), ['dispose', 'view'], `${preset}: rc.5 ResolvedToolSet surface`)
  assert.equal(Object.isFrozen(toolSet), true, `${preset}: filtered ResolvedToolSet remains immutable`)
  const capturedRequest = await root.systemPrompt.assemble({ scope: agent, toolSet })
  if (ptc) {
    assert.deepEqual(capturedRequest.tools.map(t => t.name), ['run_code'], `${preset}: PTC request exposes the reserved transport`)
    const sdk = capturedRequest.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    assert.ok(sdk.includes(names[0]), `${preset}: SDK declares ON tool`)
    assert.ok(!sdk.includes(names[1]), `${preset}: SDK omits OFF tool`)
    assert.ok(sdk.includes(mcpNames[0]), `${preset}: SDK declares ON MCP schema`)
    assert.ok(!sdk.includes(mcpNames[1]), `${preset}: SDK omits OFF MCP schema`)
    for (const unsafeName of hostManagedNames) assert.ok(sdk.includes(unsafeName), `${preset}: SDK preserves the host-admitted MCP schema ${unsafeName}`)
    const result = await ptc.execute({
      calls: [{ id: `call-${preset}`, name: 'run_code', arguments: JSON.stringify({
        code: 'await tools.' + names[0] + '({}); await tools.' + mcpNames[0] + '({})',
        description: 'Call enabled tools, including one MCP schema',
      }) }],
      signal: new AbortController().signal,
      agent,
      toolSet,
    })
    assert.equal(result.results[0].result.isError, false, `${preset}: PTC program runs enabled tool`)
    for (const name of [mcpNames[1]]) {
      await ptc.execute({
        calls: [{ id: `denied-${preset}-${name}`, name: 'run_code', arguments: JSON.stringify({
          code: `await tools.${name}({})`, description: 'A disabled MCP schema must not be bound',
        }) }],
        signal: new AbortController().signal,
        agent,
        toolSet,
      })
      assert.equal(root.tools.executable(name, agent, toolSet), undefined, `${preset}: PTC disabled/unsafe MCP schema ${name} is not executable`)
    }
    const mcpCalls = await readFile(callsFile, 'utf8')
    assert.match(mcpCalls, /search\n/, `${preset}: enabled PTC MCP call reaches the stdio server`)
    assert.doesNotMatch(mcpCalls, /lookup|snapshot|mcp__fixture_late__search/, `${preset}: disabled or unsafe PTC MCP calls never reach the server`)
  } else {
    assert.deepEqual(capturedRequest.tools.map(t => t.name).sort(), [names[0], mcpNames[0], ...hostManagedNames].sort(), `${preset}: request declarations follow enabled switch per schema`)
    assert.ok(root.tools.executable(names[0], agent, toolSet), `${preset}: ON tool resolves for execution`)
    assert.equal(root.tools.executable(names[1], agent, toolSet), undefined, `${preset}: OFF tool cannot resolve for execution`)
    assert.ok(root.tools.executable(mcpNames[0], agent, toolSet), `${preset}: ON MCP schema resolves for execution`)
    assert.equal(root.tools.executable(mcpNames[1], agent, toolSet), undefined, `${preset}: OFF MCP schema cannot resolve for execution`)
    for (const unsafeName of hostManagedNames) assert.ok(root.tools.executable(unsafeName, agent, toolSet), `${preset}: host-admitted MCP schema ${unsafeName} resolves for execution`)
    const pipeline = new ToolExecutionPipeline(root)
    const call = async name => {
      const prepared = await pipeline.prepare({ callId: `id-${name}`, name, arguments: {}, agent, toolSet, signal: new AbortController().signal })
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return pipeline.complete(prepared.exec, outcome)
    }
    const enabledResult = await call(names[0])
    assert.equal(enabledResult.isError, false, `${preset}: ON tool executes successfully`)
    const enabledMcpResult = await call(mcpNames[0])
    assert.equal(enabledMcpResult.isError, false, `${preset}: ON MCP schema executes successfully`)
    assert.match(JSON.stringify(enabledMcpResult), /called:search/, `${preset}: ON MCP call reaches the stdio server`)
    assert.deepEqual(invoked, [names[0]], `${preset}: native execution body only receives the ON call`)
    const disabledResult = await call(names[1])
    assert.equal(disabledResult.isError, true, `${preset}: OFF tool execution is denied`)
    assert.deepEqual(invoked, [names[0]], `${preset}: OFF body was never invoked`)
    const disabledMcpResult = await call(mcpNames[1])
    assert.equal(disabledMcpResult.isError, true, `${preset}: OFF MCP schema execution is denied`)
    assert.deepEqual(invoked, [names[0]], `${preset}: OFF MCP schema body was never invoked`)
    for (const unsafeName of hostManagedNames) {
      const unsafeResult = await call(unsafeName)
      assert.equal(unsafeResult.isError, false, `${preset}: the host-managed MCP schema ${unsafeName} executes`)
    }
    assert.deepEqual(invoked, [names[0], ...hostManagedNames], `${preset}: host-managed MCP bodies ran`)
  }
  assert.equal(root.tools.executable('candidate_outside_preset', agent, toolSet), undefined, `${preset}: unmounted candidate unavailable`)

  const beforeRefresh = registryChanges
  await writeFile(controlFile, JSON.stringify({ add: 'refresh' }))
  await waitFor(() => root.tools.get('mcp__fixture_docs__refresh', agent), `${preset}: MCP stdio list-changed notification registers the updated schema`)
  assert.ok(registryChanges > beforeRefresh, `${preset}: DSH emits a registry update when the MCP server list changes`)
  const refreshedSet = await root.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
  const refreshedRequest = await root.systemPrompt.assemble({ scope: agent, toolSet: refreshedSet })
  if (ptc) {
    const sdk = refreshedRequest.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    assert.ok(sdk.includes('mcp__fixture_docs__refresh'), `${preset}: next PTC request includes the new MCP schema`)
  } else {
    assert.ok(refreshedRequest.tools.some(tool => tool.name === 'mcp__fixture_docs__refresh'), `${preset}: next native request includes the new MCP schema`)
  }
  await writeFile(controlFile, JSON.stringify({ remove: 'refresh' }))
  await waitFor(() => !root.tools.get('mcp__fixture_docs__refresh', agent), `${preset}: MCP stdio removal unregisters the schema`)
  assert.ok(registryChanges > beforeRefresh + 1, `${preset}: DSH emits a registry update when an MCP schema is removed`)
  const afterRemoveSet = await root.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
  const afterRemoveRequest = await root.systemPrompt.assemble({ scope: agent, toolSet: afterRemoveSet })
  if (ptc) {
    const sdk = afterRemoveRequest.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
    assert.ok(!sdk.includes('mcp__fixture_docs__refresh'), `${preset}: next PTC request drops the removed MCP schema`)
  } else {
    assert.ok(!afterRemoveRequest.tools.some(tool => tool.name === 'mcp__fixture_docs__refresh'), `${preset}: next native request drops the removed MCP schema`)
  }
  afterRemoveSet.dispose()
  refreshedSet.dispose()
  toolSet.dispose()
  restore()
  await runtimeFiber.dispose()
  await toolsFiber.dispose()
  await promptFiber.dispose()
  await mcpFiber.dispose()
  await root.fiber.dispose()
  await rm(mcpHome, { recursive: true, force: true })
}
for (const [preset, names] of presets) await run(preset, names)
console.log(`rc.5 request + execute fixture passed for ${presets.length} synthetic scopes with a real MCP stdio fixture; shipped preset composition is not covered`)
