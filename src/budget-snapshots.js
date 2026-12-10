import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const version = 1

export function budgetSnapshots(directory, report = () => {}) {
  const writes = new Map()
  const filename = (presetId, workspaceId) => join(directory,
    createHash('sha256').update(JSON.stringify([presetId, workspaceId])).digest('hex') + '.json')

  return {
    async read(presetId, workspaceId) {
      if (!directory || !presetId) return null
      try {
        const { schema, data } = JSON.parse(await readFile(filename(presetId, workspaceId), 'utf8'))
        if (schema === version && data?.presetId === presetId && data.workspaceId === workspaceId &&
          Number.isFinite(data.snapshotAt) && data.budget && data.savedBudget &&
          [data.presets, data.workspaces, data.tools, data.skills].every(Array.isArray)) return data
      } catch (error) {
        if (error.code !== 'ENOENT') report(error)
      }
      return null
    },

    async write(state, snapshotAt = Date.now()) {
      if (!directory || !state.budget || !state.savedBudget) return
      const { actual, toolRegistryRevision, ...display } = state
      const destination = filename(state.presetId, state.workspaceId)
      const previous = writes.get(destination)
      if (previous && previous.snapshotAt > snapshotAt) return
      const operation = (async () => {
        await previous?.operation
        const temp = destination + '.' + randomUUID() + '.tmp'
        try {
          await mkdir(directory, { recursive: true })
          await writeFile(temp, JSON.stringify({ schema: version, data: { ...display, snapshotAt } }), { mode: 0o600 })
          await rename(temp, destination)
        } catch (error) {
          report(error)
          await rm(temp, { force: true }).catch(() => {})
        }
      })()
      writes.set(destination, { operation, snapshotAt })
      await operation
      if (writes.get(destination)?.operation === operation) writes.delete(destination)
    },
  }
}
