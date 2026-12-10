import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { budgetSnapshots } from '../src/budget-snapshots.js'

const state = (presetId, workspaceId, total) => ({
  presetId, workspaceId, presets: [], workspaces: [], tools: [], skills: [],
  budget: { total }, savedBudget: { total }, actual: { private: true }, toolRegistryRevision: 10,
})

test('restores each preset and workspace independently after reopening the profile store', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'dcm-snapshot-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const store = budgetSnapshots(profile)
  await Promise.all([
    store.write(state('ptc', '', 10)),
    store.write(state('ptc', 'workspace', 20)),
    store.write(state('cordis', '', 30)),
  ])
  const reopened = budgetSnapshots(profile)
  const restored = await reopened.read('ptc', '')
  assert.equal(restored.budget.total, 10)
  assert.equal(restored.actual, undefined)
  assert.equal(restored.toolRegistryRevision, undefined)
  assert.equal((await reopened.read('ptc', 'workspace')).budget.total, 20)
  assert.equal((await reopened.read('cordis', '')).budget.total, 30)
  assert.equal(await reopened.read('cordis', 'workspace'), null)
  assert.equal(await budgetSnapshots(join(profile, 'another-profile')).read('ptc', ''), null)
})

test('keeps the last complete budget after a failed estimate and ignores corrupt records', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'dcm-snapshot-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const store = budgetSnapshots(profile)
  await Promise.all([store.write(state('ptc', '', 10)), store.write(state('ptc', '', 20))])
  await store.write({ ...state('ptc', '', 30), budget: null })
  assert.equal((await store.read('ptc', '')).budget.total, 20)
  const [file] = await readdir(profile)
  await writeFile(join(profile, file), '{truncated')
  assert.equal(await store.read('ptc', ''), null)
})
