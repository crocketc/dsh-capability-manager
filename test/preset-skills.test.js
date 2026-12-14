import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectPreset, preview } from '../src/host.js'
import { sdkDeclarations } from '../src/accounting.js'

const discoveredSkills = [
  { name: 'release-checklist', description: 'Check a release.', source: 'global' },
]
const skillLoader = { name: 'skill', description: 'Load a skill', parameters: { type: 'object' },
  output: { schema: { required: ['provider', 'content'], properties: { resourceBase: {} } } } }

function contextFor(definitions, skills = discoveredSkills) {
  return {
    tools: {
      selectRoot: () => ({ sections: [] }),
      getAll: () => definitions,
    },
    skills: { list: async () => skills },
    systemPrompt: {
      assemble: async ({ toolStep }) => ({ sections: [], contexts: [], tools: toolStep.declarations, variables: {} }),
    },
  }
}

test('a preset without the skill capability displays discovered skills with no model injection', async () => {
  const ctx = contextFor([{ name: 'run_code', description: 'Run code', parameters: { type: 'object' } }])
  const facts = await inspectPreset(ctx, { id: 'minimal' }, undefined, undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)

  assert.deepEqual(result.skills.map(({ name, available, enabled }) => ({ name, available, enabled })), [
    { name: 'release-checklist', available: false, enabled: false },
  ])
  assert.equal(result.categoryCounts.skill, 0)
  assert.equal(result.count, 1)
  assert.equal(result.supportsSkills, false)
  assert.equal(result.measured.prompt.skillCatalogTokens, 0)
})

test('a skill-capable preset lists enabled catalog entries and omits disabled ones from the request', async () => {
  const ctx = contextFor([
    skillLoader,
    { name: 'run_code', description: 'Run code', parameters: { type: 'object' } },
  ])
  const facts = await inspectPreset(ctx, { id: 'standard' }, undefined, undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)

  assert.equal(result.supportsSkills, true)
  assert.deepEqual(result.skills.map(skill => skill.name), ['release-checklist'])
  assert.ok(result.measured.prompt.skillCatalogTokens > 0)
  assert.equal(result.count, 3, 'the request count includes its tool schemas and one injected skill-catalog row')
  assert.deepEqual(result.categoryCounts, { tool: 1, mcp: 0, skill: 1, runCode: 1 })

  const disabled = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: ['release-checklist'], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)
  assert.equal(disabled.skills[0].enabled, false)
  assert.equal(disabled.measured.prompt.skillCatalogTokens, 0)
  assert.equal(disabled.count, 2, 'a disabled skill is absent from the request capability count')
  assert.deepEqual(disabled.categoryCounts, { tool: 1, mcp: 0, skill: 0, runCode: 1 })

  const skillToolOff = await preview(ctx, facts, {
    disabledTools: ['skill'], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)
  assert.equal(skillToolOff.measured.prompt.skillCatalogTokens, 0)
  assert.equal(skillToolOff.skills[0].available, false)
  assert.equal(skillToolOff.skills[0].enabled, false)
  assert.equal(skillToolOff.count, 1, 'only the fixed run_code entry remains when the skill tool and catalog are absent')
  assert.deepEqual(skillToolOff.categoryCounts, { tool: 0, mcp: 0, skill: 0, runCode: 1 })
})

test('preset excludedSkills are visible but absent from first-request budgets', async () => {
  const ctx = contextFor([skillLoader], [
    ...discoveredSkills,
    { name: 'official-plugins', description: 'Installed official plugins.', source: 'global' },
  ])
  ctx.agentPresets = { readDocument: async id => ({ agentPreset: id,
    content: "- id: tool-skill\n  name: '@deepseek-ai/dsh-tool-skill'\n  config:\n    excludedSkills: [official-plugins]\n" }) }
  const facts = await inspectPreset(ctx, { id: 'cordis' }, undefined, undefined, undefined, 'cordis')
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)

  assert.deepEqual(result.skillNames, ['release-checklist'])
  assert.equal(result.categoryCounts.skill, 1)
  assert.deepEqual(result.skills.map(({ name, available, enabled, reason }) => ({ name, available, enabled, reason })), [
    { name: 'release-checklist', available: true, enabled: true, reason: undefined },
    { name: 'official-plugins', available: false, enabled: false, reason: '当前预设已排除该技能' },
  ])
})

test('a tool that shadows the DSH skill loader cannot add a skill catalog', async () => {
  const ctx = contextFor([{ name: 'skill', description: 'Custom tool', parameters: {} }])
  const facts = await inspectPreset(ctx, {}, undefined, undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)
  assert.equal(result.categoryCounts.tool, 1)
  assert.equal(result.categoryCounts.skill, 0)
  assert.equal(result.skills[0].available, false)
})

test('a manual-only skill is visible, locked off and absent from the request budget', async () => {
  const manual = { name: 'manual-checklist', description: 'Run by hand.', source: 'project-dsh',
    invocation: { modelInvocable: false, userInvocable: true } }
  const ctx = contextFor([skillLoader], [manual])
  const facts = await inspectPreset(ctx, { id: 'standard' }, '/workspace', undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [manual.name], importedSkills: [],
  }, [], sdkDeclarations)
  assert.deepEqual(result.skills.map(({ name, group, available, enabled, tokens }) => ({ name, group, available, enabled, tokens })), [
    { name: manual.name, group: 'workspace', available: false, enabled: false, tokens: 0 },
  ])
  assert.equal(result.categoryCounts.skill, 0)
  assert.equal(result.measured.prompt.skillCatalogTokens, 0)
})

test('a project override keeps both directories visible but contributes only once', async () => {
  const ctx = contextFor([skillLoader])
  const base = { ...discoveredSkills[0], path: '/global/a/SKILL.md' }
  ctx.skills.list = async ({ cwd }) => cwd
    ? [{ ...base, source: 'project-dsh', path: '/project/a/SKILL.md' }] : [base]
  const facts = await inspectPreset(ctx, {}, '/project')
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)
  assert.deepEqual(result.skills.map(row => row.directory), ['/project/a', '/global/a'])
  assert.equal(result.categoryCounts.skill, 1)
  assert.match(result.skills[1].reason, /优先/)
})
