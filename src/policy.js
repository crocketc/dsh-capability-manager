import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

export const reservedTools = new Set(['run_code'])

function names(values) {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value || value.length > 256)) {
    throw new TypeError('无效的能力名称清单')
  }
  return [...new Set(values)].sort()
}

function normalize(policy) {
  return {
    disabledTools: names(policy.disabledTools ?? []).filter(name => !reservedTools.has(name)),
    enabledTools: names(policy.enabledTools ?? []).filter(name => !reservedTools.has(name)),
    disabledSkills: names(policy.disabledSkills ?? []),
    enabledSkills: names(policy.enabledSkills ?? []),
  }
}

export async function openPolicyStore(file) {
  let persisted
  try {
    persisted = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    persisted = { version: 1, presets: {}, importedSkills: [] }
  }
  if (persisted.version !== 1 || !persisted.presets || Array.isArray(persisted.presets)) {
    throw new Error('不支持的能力配置文件格式')
  }
  let state = {
    presets: new Map(Object.entries(persisted.presets).map(([id, policy]) => [id, normalize(policy)])),
    importedSkills: names(persisted.importedSkills ?? []),
  }
  let pending = Promise.resolve()
  const publishing = new Set()
  function update(mutator, publication) {
    const written = pending.then(async () => {
      const next = { presets: new Map(state.presets), importedSkills: [...state.importedSkills] }
      mutator(next)
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, presets: Object.fromEntries(next.presets), importedSkills: next.importedSkills }, null, 2), { flag: 'wx' })
        if (publication) {
          publishing.add(publication.name)
          await publication.publish()
        }
        await rename(temporary, file)
        state = next
      } finally {
        if (publication) publishing.delete(publication.name)
        await rm(temporary, { force: true })
      }
    })
    pending = written.catch(() => {})
    return written
  }
  return {
    get(id) {
      return { ...normalize(state.presets.get(id) ?? {}), importedSkills: [...new Set([...state.importedSkills, ...publishing])] }
    },
    save(id, policy) {
      if (typeof id !== 'string' || !id || id.length > 256) throw new TypeError('无效的 Agent 预设')
      return update(next => next.presets.set(id, normalize(policy)))
    },
    registerImport(name, publish) {
      return update(next => { next.importedSkills = names([...next.importedSkills, name]) }, { name, publish })
    },
  }
}

export function toolEnabled(policy, name, original) {
  if (reservedTools.has(name)) return original
  return !policy.disabledTools.includes(name) && (original || policy.enabledTools.includes(name))
}

export function skillEnabled(policy, name) {
  return policy.supportsSkills !== false && !policy.disabledSkills.includes(name) &&
    (!policy.importedSkills.includes(name) || policy.enabledSkills.includes(name))
}
