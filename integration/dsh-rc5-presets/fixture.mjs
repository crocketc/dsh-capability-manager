import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { applyScopedToolVisibility } from '../../src/host.js'

const here = dirname(fileURLToPath(import.meta.url))
const home = await mkdtemp(resolve(here, '.tmp-dsh-rc5-presets-'))
const workspace = await mkdtemp(join(tmpdir(), 'dsh-rc5-agent-workspace-'))
process.env.DSH_HOME = home
const config = resolve(home, 'cordis.yml')
await writeFile(config, '[]\n', 'utf8')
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
  declaration.config.plugins.push({ id: 'fixture-tools', name: './fixture-tools.mjs' })
}
const presets = presetLayers.flatMap(({ patches }) => patches)
presets.push({ insert: [{
  id: 'preset-fixture-custom',
  name: '@deepseek-ai/dsh-agent-preset',
  config: {
    id: 'custom',
    order: 5,
    plugins: [{ id: 'fixture-tools', name: './fixture-tools.mjs' }],
  },
}] })
const transportOnly = [
  { id: 'webserver', disabled: true },
  { id: 'web-runtime', disabled: true },
  { id: 'connection', disabled: true },
]
let ctx
const handles = []
const policies = new Map()
const expectedExecutions = []
try {
  ctx = await boot('fixture', config, [...basePatch, ...webPatch, ...transportOnly, ...presets], undefined, pathToFileURL(here + '/').href)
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
      policies.set(agent, { disabledTools: ['fixture_disabled'] })
      const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
      try {
        assert.ok(ctx.tools.executable('fixture_enabled', agent, toolSet), `${presetId}: ON tool resolves at the execution lookup`)
        assert.equal(ctx.tools.executable('fixture_disabled', agent, toolSet), undefined, `${presetId}: OFF tool is unavailable at the execution lookup`)
        const assembly = await ctx.systemPrompt.assemble({ scope: agent, toolSet })
        const execute = (name, args = {}) => ctx.tools.execute({
          calls: [{ id: `fixture-${presetId}-${name}-${randomUUID()}`, name, arguments: JSON.stringify(args) }],
          signal: new AbortController().signal,
          agent,
          toolSet,
        })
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
        }
      } finally {
        toolSet.dispose()
      }
    }
  } finally {
    restore()
  }
  console.log('rc.5 real preset Agent request + execution composition passed for:', ids.join(', '))
} finally {
  for (const handle of handles.reverse()) await handle.dispose()
  await ctx?.fiber.dispose()
  await rm(workspace, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
}


