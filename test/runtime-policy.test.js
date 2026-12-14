import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'
import { openPolicyStore } from '../src/policy.js'

async function runtime(t, { preset = 'standard', supportsSkills = false, disabledSkills = [] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-capability-policy-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const handlers = new Map()
  let route
  let guard
  let masked = new Set()
  const agent = { ctx: { tools: { restrict({ deny }) { masked = new Set(deny); return () => masked.clear() } } } }
  const other = { ctx: {} }
  const skillLoader = { name: 'skill', output: { schema: { required: ['provider', 'content'], properties: { resourceBase: {} } } } }
  const inherited = [{ name: 'global-tool' }, ...(supportsSkills ? [skillLoader] : [])]
  const own = [{ name: 'local-tool' }]
  const tools = {
    guard(handler) { guard = handler; return () => { guard = undefined } },
    view(scope) {
      // RC5's native mask applies to inherited entries; local registrations are appended afterward.
      const visible = new Map([...inherited.filter(tool => scope !== agent || !masked.has(tool.name)),
        ...(scope === agent || scope === other ? own : [])].map(tool => [tool.name, tool]))
      return { visible, registrations: new Map([...visible].map(([name, definition]) => [name, { definition }])),
        restrictableNames: new Set(inherited.map(tool => tool.name)) }
    },
    definitions(scope) { return [...this.view(scope).visible.values()] },
    executable(name, scope) { return this.view(scope).registrations.get(name)?.definition },
  }
  const availableSkill = { name: 'release-checklist', description: 'Check a release.', source: 'global' }
  const skills = {
    list: async () => [availableSkill],
    get: async name => name === availableSkill.name ? availableSkill : undefined,
    snapshot: async () => ({ skills: [availableSkill] }),
  }
  const ctx = {
    tools, skills,
    agents: { get: () => agent },
    agentPresets: {
      composedPreset: () => preset,
      list: async () => [{ id: preset }],
      acquireScope: async () => ({ key: {}, async [Symbol.asyncDispose]() {} }),
    },
    workspaceRegistry: { list: () => [] },
    connection: { fetch: { register: entry => { route = entry.fetch } } },
    logger: { warn() {} },
    on: (event, handler) => handlers.set(event, handler),
    effect: create => create(),
  }
  const file = join(home, 'dsh-capability-manager.json')
  const store = await openPolicyStore(file)
  await store.save(preset, { disabledTools: ['global-tool', 'local-tool'], disabledSkills })
  await apply(ctx)
  return { agent, other, ctx, home, file, handlers, skillLoader, denial: input => guard?.(input), post: body => route(new Request('http://localhost/plugin', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-capability-manager': '1' },
    body: JSON.stringify(body),
  })) }
}

test('a disabled scoped tool is absent from declarations and execution only in the managed agent', async t => {
  const { agent, other, ctx, handlers } = await runtime(t)
  handlers.get('agent/created')({ agent, source: 'startup' })
  assert.deepEqual(ctx.tools.definitions(agent), [])
  assert.equal(ctx.tools.executable('local-tool', agent), undefined)
  assert.equal(ctx.tools.executable('local-tool', other)?.name, 'local-tool')
})

test('records the first request of a resumed blank session and freezes its effective preset', async t => {
  for (const preset of ['ptc', 'standard']) {
    await t.test(preset, async t => {
      const { agent, ctx, handlers, post } = await runtime(t, { preset })
      const events = [{ type: 'session/end-seed', seq: 0, data: {} }]
      if (preset !== 'ptc') events.push({ type: 'agent-preset/selected', seq: 1, data: { agentPreset: preset } })
      const session = agent.session = {
        id: 'session-blank-first-request',
        header: { agentPreset: 'ptc', isSeeded: false },
        requestHeader: () => events.find(event => event.type === 'request/header'),
        ownEvents: () => events,
      }
      handlers.get('agent/created')({ agent, source: 'resume' })
      if (preset !== 'ptc') handlers.get('agent-preset/selected')(session.id)
      const tools = [{ name: 'lookup', parameters: { type: 'object' } }]
      await handlers.get('system-prompt/assemble')(null, { scope: agent, signal: new AbortController().signal,
        toolStep: { declares: () => true } }, async () => ({ tools, sections: [] }))
      events.push({ type: 'step/start', seq: 2, data: { turn: 1, step: 1 } })
      events.push({ type: 'request/header', seq: 3, data: { reason: 'initial', header: { tools } } })
      handlers.get('session/event')(session, events.at(-1))
      ctx.agentPresets.composedPreset = () => 'cordis'
      events.push({ type: 'assistant/message', seq: 4, data: { turn: 1, step: 1 } })
      handlers.get('session/event')(session, events.at(-1))
      const { actual } = await (await post({ action: 'actual', sessionId: session.id })).json()
      assert.equal(actual?.presetId, preset)
      assert.deepEqual(actual?.budget.toolNames, ['lookup'])
    })
  }
})

test('does not start managing inherited or already-requested sessions when they resume', async t => {
  const { agent, ctx, handlers } = await runtime(t)
  for (const session of [
    { header: { isSeeded: true }, requestHeader: () => undefined },
    { header: { isSeeded: false }, requestHeader: () => ({}) },
  ]) {
    agent.session = session
    handlers.get('agent/created')({ agent, source: 'resume' })
    assert.deepEqual(ctx.tools.definitions(agent).map(tool => tool.name), ['global-tool', 'local-tool'])
  }
})

test('skill discovery and user-invoked retrieval remain available outside model assembly', async t => {
  const { agent, ctx, handlers } = await runtime(t, { preset: 'minimal' })
  handlers.get('agent/created')({ agent, source: 'startup' })

  assert.equal((await ctx.skills.get('release-checklist', { scope: agent })).name, 'release-checklist')
  assert.deepEqual((await ctx.skills.list({ scope: agent })).map(skill => skill.name), ['release-checklist'])
})

test('a disabled skill is blocked in the model catalog and tool dispatch but stays manually accessible', async t => {
  const { agent, other, ctx, handlers, skillLoader, denial } = await runtime(t, {
    preset: 'standard', supportsSkills: true, disabledSkills: ['release-checklist'],
  })
  handlers.get('agent/created')({ agent, source: 'startup' })

  const signal = new AbortController().signal
  await handlers.get('agent/pre-step')({ agent, signal }, async () => {
    const lookup = { scope: agent, signal }
    assert.deepEqual((await ctx.skills.snapshot(lookup)).skills, [])
    assert.equal((await ctx.skills.get('release-checklist', lookup)).name, 'release-checklist')
  })
  // DSH 0.3.0-rc.1 supplies the resolved definition on ToolExecution and no longer
  // exposes ctx.tools.executable(). Keep this test on the RC1 contract.
  delete ctx.tools.executable
  assert.ok(denial({ agent, name: 'skill', arguments: { name: 'release-checklist' }, definition: skillLoader }))
  assert.equal(denial({ agent: other, name: 'skill', arguments: { name: 'release-checklist' }, definition: skillLoader }), undefined)
  assert.deepEqual((await ctx.skills.snapshot({ scope: agent })).skills.map(skill => skill.name), ['release-checklist'])
})

test('a destination appearing between duplicate detection and publication does not persist an import', async t => {
  const { ctx, home, file, post } = await runtime(t)
  const target = join(home, 'skills', 'test-skill')
  ctx.skills.list = async () => {
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'existing.txt'), 'a concurrently published directory')
    return []
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ files: [
    { path: 'SKILL.md', contents: '---\nname: test-skill\ndescription: Test import\n---\n' },
  ] }))
  const response = await post({ action: 'import', target: 'global',
    selection: { source: 'skills.sh', repository: 'owner/repo', path: 'test-skill' } })
  assert.ok(response.status >= 400)
  assert.deepEqual((await openPolicyStore(file)).get('standard').importedSkills, [])
  assert.equal(await readFile(join(target, 'existing.txt'), 'utf8'), 'a concurrently published directory')
})

test('a failed policy write rolls back the skill directory published by this import', async t => {
  const { home, file, post } = await runtime(t)
  await rm(file)
  await mkdir(file)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ files: [
    { path: 'SKILL.md', contents: '---\nname: test-skill\ndescription: Test import\n---\n' },
  ] }))
  const response = await post({ action: 'import', target: 'global',
    selection: { source: 'skills.sh', repository: 'owner/repo', path: 'test-skill' } })
  assert.ok(response.status >= 400)
  await assert.rejects(readFile(join(home, 'skills', 'test-skill', 'SKILL.md')), { code: 'ENOENT' })
})
