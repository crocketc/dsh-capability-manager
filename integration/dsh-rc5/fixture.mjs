import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc'
import { applyScopedToolVisibility } from '../../src/host.js'

const presets = [
  ['standard', ['bash', 'read_file']],
  ['ptc', ['search_files', 'read_file']],
  ['minimal', ['working_directory', 'read_file']],
  ['cordis', ['write_file', 'read_image']],
  ['custom', ['custom_alpha', 'custom_beta']],
]
const run = async (preset, names) => {
  const root = new Context()
  const promptFiber = await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
  const toolsFiber = await root.plugin(ToolRuntime)
  const agent = { session: { id: `session-${preset}`, append: () => 1 }, ctx: root }
  const invoked = []
  for (const name of names) {
    root.tools.register({
      name,
      description: `${preset}:${name}`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, render: () => [] },
      execute: async () => { invoked.push(name); return { ok: true } },
    })
  }
  const runtime = {
    language: 'typescript', isolation: 'fixture', programFormat: 'function-body',
    resolve: request => ({ ...request, cwd: 'C:/fixture', timeoutMs: null }),
    async run(spec) {
      const functions = spec.bindings[0].functions
      assert.equal(Object.hasOwn(functions, names[0]), true, `${preset}: ON tool is bound into PTC`)
      assert.equal(Object.hasOwn(functions, names[1]), false, `${preset}: OFF tool is absent from PTC bindings`)
      return { value: await functions[names[0]]({}), logs: [] }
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
  const policies = new Map([[agent, { disabledTools: [names[1]] }]])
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
    const result = await ptc.execute({
      calls: [{ id: `call-${preset}`, name: 'run_code', arguments: JSON.stringify({ code: 'await tools.' + names[0] + '({})', description: 'Call the enabled tool' }) }],
      signal: new AbortController().signal,
      agent,
      toolSet,
    })
    assert.equal(result.results[0].result.isError, false, `${preset}: PTC program runs enabled tool`)
  } else {
    assert.deepEqual(capturedRequest.tools.map(t => t.name), [names[0]], `${preset}: request declarations follow enabled switch`)
    assert.ok(root.tools.executable(names[0], agent, toolSet), `${preset}: ON tool resolves for execution`)
    assert.equal(root.tools.executable(names[1], agent, toolSet), undefined, `${preset}: OFF tool cannot resolve for execution`)
    const pipeline = new ToolExecutionPipeline(root)
    const call = async name => {
      const prepared = await pipeline.prepare({ callId: `id-${name}`, name, arguments: {}, agent, toolSet, signal: new AbortController().signal })
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return pipeline.complete(prepared.exec, outcome)
    }
    const enabledResult = await call(names[0])
    assert.equal(enabledResult.isError, false, `${preset}: ON tool executes successfully`)
    assert.deepEqual(invoked, [names[0]], `${preset}: execution body only receives ON call`)
    const disabledResult = await call(names[1])
    assert.equal(disabledResult.isError, true, `${preset}: OFF tool execution is denied`)
    assert.deepEqual(invoked, [names[0]], `${preset}: OFF body was never invoked`)
  }
  assert.equal(root.tools.executable('candidate_outside_preset', agent, toolSet), undefined, `${preset}: unmounted candidate unavailable`)
  toolSet.dispose()
  restore()
  await runtimeFiber.dispose()
  await toolsFiber.dispose()
  await promptFiber.dispose()
  await root.fiber.dispose()
}
for (const [preset, names] of presets) await run(preset, names)
console.log(`rc.5 request + execute fixture passed for ${presets.length} isolated synthetic scopes`)
