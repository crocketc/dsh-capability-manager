import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const clientSource = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

function sessionPicker() {
  let registration
  runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: value => { registration = value } } },
  })
  const module = registration.factory(specifier => {
    assert.equal(specifier, 'react')
    return { createElement() {}, Fragment: Symbol('Fragment') }
  })
  assert.ok(module.sessionPicker, 'the client module exposes the session-picker behavior used by its panel')
  return module.sessionPicker
}

function session(id, overrides = {}) {
  return {
    id, title: id, displayTitle: id, origin: 'user', blank: false,
    retainedBy: {}, ...overrides,
  }
}

function state(rows, mainSessionId) {
  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  if (mainSessionId) byId[mainSessionId] = { ...byId[mainSessionId], retainedBy: { mainView: 1 } }
  return { ids: rows.map(row => row.id), byId }
}

test('session choices follow sidebar visibility and resolve a side or child view to its visible parent', () => {
  const picker = sessionPicker()
  const root = session('root', { title: 'Project chat' })
  const side = session('side', { origin: 'side', parentId: root.id })
  const child = session('child', { origin: 'subagent', parentId: side.id })
  const hiddenBlank = session('blank-old', { blank: true, title: '' })
  const currentBlank = session('blank-current', { blank: true, title: '' })
  const list = state([root, side, child, hiddenBlank, currentBlank], child.id)

  assert.equal(picker.currentSidebarSessionId(list), root.id)
  assert.deepEqual(JSON.parse(JSON.stringify(picker.options(list, [], 'default', key => key))), [
    { id: root.id, label: 'Project chat' },
  ])
  const blankList = state([root, currentBlank], currentBlank.id)
  assert.deepEqual(JSON.parse(JSON.stringify(picker.options(blankList, [], 'default', key => key))), [
    { id: root.id, label: 'Project chat' },
    { id: currentBlank.id, label: 'session.new' },
  ])
})

test('session titles match sidebar text and localized new or unnamed labels, never directory or id fallbacks', () => {
  const picker = sessionPicker()
  const list = state([
    session('titled', { title: '  Named conversation  ', displayTitle: 'folder-name' }),
    session('untitled', { title: '', cwd: 'C:/work/project', displayTitle: 'project' }),
    session('new', { title: '', blank: true, displayTitle: 'session-id' }),
  ], 'new')
  const translate = key => ({ 'session.new': 'New Session', 'session.untitled': 'Untitled' })[key]

  assert.deepEqual(JSON.parse(JSON.stringify(picker.options(list, [], 'default', translate))), [
    { id: 'titled', label: '  Named conversation  ' },
    { id: 'untitled', label: 'Untitled' },
    { id: 'new', label: 'New Session' },
  ])
})

test('archived session choices follow default, show, and only sidebar filters', () => {
  const picker = sessionPicker()
  const list = state([session('live'), session('archived')])
  const archived = ['archived']
  const ids = filter => JSON.parse(JSON.stringify(picker.options(list, archived, filter, key => key)))
    .map(row => row.id)

  assert.deepEqual(ids('default'), ['live'])
  assert.deepEqual(ids('show'), ['live', 'archived'])
  assert.deepEqual(ids('only'), ['archived'])
})

test('the current default is offered only when the current sidebar row is visible', () => {
  const picker = sessionPicker()
  const list = state([session('current'), session('archived')], 'current')
  const options = picker.options(list, ['archived'], 'only', key => key)

  assert.equal(picker.selectedSessionId(undefined, 'current', options), undefined)
  assert.equal(picker.selectedSessionId(undefined, 'archived', options), 'archived')
  assert.equal(picker.selectedSessionId('current', 'archived', options), undefined)
  assert.equal(picker.selectedSessionId(null, 'archived', options), undefined)
})

test('selecting or clearing a session preserves the current detail view', () => {
  const picker = sessionPicker()
  const selected = { sessionId: undefined, showActual: false }
  const budget = picker.selectionReducer(selected, { type: 'select', sessionId: 'session-a' })
  const actual = picker.selectionReducer(budget, { type: 'toggle-view' })
  const cleared = picker.selectionReducer(actual, { type: 'select', sessionId: '' })

  assert.deepEqual(JSON.parse(JSON.stringify(budget)), { sessionId: 'session-a', showActual: false })
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), { sessionId: 'session-a', showActual: true })
  assert.deepEqual(JSON.parse(JSON.stringify(cleared)), { sessionId: null, showActual: true })
})

test('review sessions follow workspace membership, including unassigned sessions', () => {
  const picker = sessionPicker()
  const list = state([session('a'), session('b'), session('unassigned')])
  const workspaces = [{ workspaceId: 'A', sessionIds: ['a'] }, { workspaceId: 'B', sessionIds: ['b'] }]
  const ids = workspaceId => Array.from(picker.options(list, [], 'default', key => key, workspaces, workspaceId), row => row.id)
  assert.deepEqual(ids('A'), ['a'])
  assert.deepEqual(ids('B'), ['b'])
  assert.deepEqual(ids(''), ['unassigned'])
})

test('the private DSH view-store reader tracks live state and accepts only known archived filters', () => {
  const picker = sessionPicker()
  let snapshot = { archivedFilter: 'default' }
  const listeners = new Set()
  const instance = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const entry = { store: { spec: { persist: 'dsh.workspace.view.v5' }, create: () => instance } }
  const slots = {
    entries: name => name === 'sidebar.workspaces' ? [entry] : [],
    subscribe: (_name, listener) => { slotListener = listener; return () => { slotListener = undefined } },
  }
  let slotListener
  const read = () => picker.readArchivedFilter(slots)

  assert.equal(read(), 'default')
  snapshot = { archivedFilter: 'show' }
  assert.equal(read(), 'show')
  snapshot = { archivedFilter: 'only' }
  assert.equal(read(), 'only')
  snapshot = { archivedFilter: 'unknown' }
  assert.equal(read(), 'default')
  assert.equal(picker.readArchivedFilter({ entries: () => [] }), 'default')

  let updates = 0
  const unsubscribe = picker.subscribeArchivedFilter(slots, () => { updates += 1 })
  assert.equal(updates, 1)
  snapshot = { archivedFilter: 'show' }
  for (const listener of listeners) listener()
  assert.equal(read(), 'show')
  assert.equal(updates, 2)
  unsubscribe()
  snapshot = { archivedFilter: 'only' }
  for (const listener of listeners) listener()
  assert.equal(updates, 2)
})
