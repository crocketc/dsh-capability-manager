import test from 'node:test'
import assert from 'node:assert/strict'
import { formatGitHubComparison } from '../src/plugin-update.js'

const installed = 'a'.repeat(40)
const latest = 'b'.repeat(40)

test('GitHub ahead comparison exposes the head commit as an available update', () => {
  assert.deepEqual(formatGitHubComparison('1.2.3', installed, {
    status: 'ahead', ahead_by: 2, base_commit: { sha: installed }, head_commit: { sha: latest },
  }), {
    version: '1.2.3', update: 'bbbbbbb', status: 'checked', source: 'git',
    detail: '比较的是 GitHub 仓库默认分支 HEAD；DSH profile 未保留原始分支或标签。',
  })
})

test('GitHub identical comparison reports the installed commit as current', () => {
  assert.deepEqual(formatGitHubComparison('1.2.3', installed, {
    status: 'identical', ahead_by: 0, base_commit: { sha: installed }, head_commit: { sha: installed },
  }), {
    version: '1.2.3', status: 'checked', source: 'git',
    detail: '比较的是 GitHub 仓库默认分支 HEAD；DSH profile 未保留原始分支或标签。',
  })
})

test('GitHub diverged comparison stays unavailable instead of suggesting an update', () => {
  assert.deepEqual(formatGitHubComparison('1.2.3', installed, {
    status: 'diverged', ahead_by: 3, base_commit: { sha: installed }, head_commit: { sha: latest },
  }), {
    version: '1.2.3', status: 'unavailable', source: 'git',
    detail: '比较的是 GitHub 仓库默认分支 HEAD；DSH profile 未保留原始分支或标签。',
  })
})
