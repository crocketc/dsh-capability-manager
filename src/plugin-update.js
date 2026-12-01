export function formatGitHubComparison(version, installed, comparison) {
  const detail = '比较的是 GitHub 仓库默认分支 HEAD；DSH profile 未保留原始分支或标签。'
  if (comparison?.base_commit?.sha?.toLowerCase() !== installed.toLowerCase()) {
    return { version, status: 'unavailable', source: 'git', detail }
  }
  if (comparison?.status === 'identical') return { version, status: 'checked', source: 'git', detail }
  const latest = comparison?.head_commit?.sha
  if (comparison?.status === 'ahead' && Number.isInteger(comparison.ahead_by) && comparison.ahead_by > 0 &&
    typeof latest === 'string' && /^[0-9a-f]{40}$/i.test(latest)) {
    return { version, update: latest.slice(0, 7), status: 'checked', source: 'git', detail }
  }
  return { version, status: 'unavailable', source: 'git', detail }
}
