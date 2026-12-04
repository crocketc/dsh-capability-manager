import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectPreset, preview, applySkillVisibility } from '../src/host.js'
import { sdkDeclarations } from '../src/accounting.js'

const discoveredSkills = [
  { name: 'release-checklist', description: 'Check a release.', source: 'global' },
]

function contextFor(definitions, skills = discoveredSkills) {
  return {
    tools: {
      selectRoot: () => ({ sections: [] }),
      getAll: () => definitions,
    },
    skills: { list: async () => skills },
    systemPrompt: {
      assemble: async () => ({ sections: [], contexts: [], tools: [], variables: {} }),
    },
  }
}

test('a preset without the skill capability has an empty skill catalog and zero skill count', async () => {
  const ctx = contextFor([{ name: 'run_code', description: 'Run code', parameters: { type: 'object' } }])
  const facts = await inspectPreset(ctx, { id: 'minimal' }, undefined, undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)

  assert.deepEqual(result.skills, [])
  assert.equal(result.count, 1)
  assert.equal(result.supportsSkills, false)
  assert.equal(result.measured.prompt.skillCatalogTokens, 0)
})

test('a skill-capable preset lists enabled catalog entries and omits disabled ones from the request', async () => {
  const ctx = contextFor([
    { name: 'skill', description: 'Load a skill', parameters: { type: 'object' } },
    { name: 'run_code', description: 'Run code', parameters: { type: 'object' } },
  ])
  const facts = await inspectPreset(ctx, { id: 'standard' }, undefined, undefined)
  const result = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: [], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)

  assert.equal(result.supportsSkills, true)
  assert.deepEqual(result.skills.map(skill => skill.name), ['release-checklist'])
  assert.ok(result.measured.prompt.skillCatalogTokens > 0)

  const disabled = await preview(ctx, facts, {
    disabledTools: [], enabledTools: [], disabledSkills: ['release-checklist'], enabledSkills: [], importedSkills: [],
  }, [], sdkDeclarations)
  assert.equal(disabled.skills[0].enabled, false)
  assert.equal(disabled.measured.prompt.skillCatalogTokens, 0)
})

test('a disabled skill cannot be retrieved through either registry-backed loading path', async () => {
  const available = new Map(discoveredSkills.map(skill => [skill.name, skill]))
  const registry = {
    get: async name => available.get(name),
    list: async () => [...available.values()],
    snapshot: async () => ({ skills: [...available.values()] }),
  }
  const scope = {}
  const policy = { disabledSkills: ['release-checklist'], enabledSkills: [], importedSkills: [] }
  applySkillVisibility(registry, key => key === scope ? policy : undefined)

  const loadedBySkillTool = await registry.get('release-checklist', { scope })
  const loadedBySlashCommand = await registry.get('release-checklist', { scope })
  const listed = await registry.list({ scope })
  const snapshot = await registry.snapshot({ scope })

  assert.equal(loadedBySkillTool, undefined)
  assert.equal(loadedBySlashCommand, undefined)
  assert.deepEqual(listed, [])
  assert.deepEqual(snapshot.skills, [])
})
