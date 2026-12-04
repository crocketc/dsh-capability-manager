import test from 'node:test'
import assert from 'node:assert/strict'
import { applyScopedToolVisibility } from '../src/host.js'

const presetTools = new Map([
  ['standard', ['read', 'write']],
  ['ptc', ['bash', 'grep']],
  ['minimal', ['todo_write', 'working_directory']],
  ['cordis', ['image', 'web_search']],
  ['custom', ['custom_read', 'custom_write']],
])

function runtimeFor(presetId) {
  const agent = { presetId, ctx: {} }
  const other = { presetId, ctx: {} }
  const definitions = new Map(presetTools.get(presetId).map(name => [name, {
    name, description: `${name} tool`, parameters: { type: 'object' },
  }]))
  const policies = new WeakMap([[agent, { disabledTools: [presetTools.get(presetId)[1]] }]])
  const api = {
    async resolve({ agent: scope }) {
      const visible = new Map(definitions)
      return {
        view: () => visible,
        dispose() {},
      }
    },
  }
  const restore = applyScopedToolVisibility(api, scope => policies.get(scope))
  return { agent, other, api, policies, restore }
}

test('the resolved request tool set is also the only executable set for all presets', async t => {
  for (const presetId of presetTools.keys()) {
    await t.test(presetId, async () => {
      const { agent, other, api, policies, restore } = runtimeFor(presetId)
      const [enabledName, disabledName] = presetTools.get(presetId)
      const requestSet = await api.resolve({ agent })
      const requestTools = [...requestSet.view(agent).keys()]

      assert.deepEqual(requestTools, [enabledName])
      assert.equal(requestSet.view(agent).get(enabledName)?.name, enabledName)
      assert.equal(requestSet.view(agent).get(disabledName), undefined)

      // Native declarations and dispatch are both read from the resolved step.
      const nativeRequest = { tools: [...requestSet.view(agent).values()] }
      const dispatch = name => requestSet.view(agent).get(name)
      assert.deepEqual(nativeRequest.tools.map(tool => tool.name), [enabledName])
      assert.equal(dispatch(enabledName)?.name, enabledName)
      assert.equal(dispatch(disabledName), undefined)

      // A PTC SDK and its bindings are derived from the same per-step view.
      const sdkDeclarations = [...requestSet.view(agent).values()].map(tool => tool.name)
      const sdkBinding = name => requestSet.view(agent).get(name)
      assert.deepEqual(sdkDeclarations, [enabledName])
      assert.equal(sdkBinding(enabledName)?.name, enabledName)
      assert.equal(sdkBinding(disabledName), undefined)

      // Agent-local policy never changes the shared registry or another Agent.
      const otherRequest = await api.resolve({ agent: other })
      assert.deepEqual([...otherRequest.view(other).keys()], presetTools.get(presetId))

      // Saving the switch ON affects a new Agent; existing-session hot reload is
      // deliberately outside this behavior contract.
      const nextSession = { presetId, ctx: {} }
      policies.set(nextSession, { disabledTools: [] })
      const nextRequest = await api.resolve({ agent: nextSession })
      assert.deepEqual([...nextRequest.view(nextSession).keys()], presetTools.get(presetId))
      assert.equal(nextRequest.view(nextSession).get(disabledName)?.name, disabledName)
      restore()
    })
  }
})
