import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

const execFile = promisify(execFileCallback);
const SKILLS_SEARCH = 'https://skills.sh/api/search';
const SKILLS_DOWNLOAD = 'https://skills.sh/api/download';
const MAX_QUERY = 100;
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const SAFE_SEGMENT = /^(?!\.\.?$)(?!.*[. ]$)(?!^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[A-Za-z0-9._-]{1,128}$/i;

function fail(message) { throw new Error(message); }

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || value.includes('\\') || value.startsWith('/') || value.includes('\0')) return false;
  const parts = value.split('/');
  return parts.length <= 32 && parts.every(part => SAFE_SEGMENT.test(part));
}

function parseRepository(input) {
  if (typeof input !== 'string') fail('GitHub 来源必须是 owner/repo 或公开 GitHub URL');
  const raw = input.trim();
  let match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(raw);
  if (!match) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.search || url.hash) fail('仅支持公开 GitHub 仓库 URL');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length === 2) match = [raw, parts[0], parts[1]];
      else if (parts.length >= 4 && parts[2] === 'tree') match = [raw, parts[0], parts[1]];
    } catch (error) { if (error.message.startsWith('仅支持')) throw error; }
  }
  if (!match || match[2] === '.' || match[2] === '..') fail('请输入精确的 GitHub owner/repo 或仓库 URL');
  return { owner: match[1], repo: match[2].replace(/\.git$/i, ''), url: `https://github.com/${match[1]}/${match[2].replace(/\.git$/i, '')}.git` };
}

function frontmatter(markdown) {
  const block = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!block) return null;
  const scalar = key => {
    const line = block.split(/\r?\n/).find(row => new RegExp(`^${key}:\\s*`).test(row));
    if (!line) return '';
    let value = line.slice(line.indexOf(':') + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    return value.trim();
  };
  const name = scalar('name');
  const description = scalar('description');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !description || description.length > 1000) return null;
  return { name, description };
}

function searchUrl(query) {
  const url = new URL(SKILLS_SEARCH);
  url.searchParams.set('q', query);
  return url;
}

async function fetchJson(url, limit = 1024 * 1024) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) fail(`技能目录请求失败 (${response.status})`);
  const data = await response.arrayBuffer();
  if (data.byteLength > limit) fail('技能目录响应过大');
  return JSON.parse(Buffer.from(data).toString('utf8'));
}

async function git(args, cwd) {
  const { stdout } = await execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 120000, windowsHide: true });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

function parseTree(buffer) {
  const records = [];
  for (const item of buffer.toString('utf8').split('\0')) {
    if (!item) continue;
    const tab = item.indexOf('\t');
    const header = item.slice(0, tab).split(' ');
    const path = item.slice(tab + 1);
    if (header.length !== 3 || !safeRelativePath(path)) continue;
    const [mode, type, oid] = header;
    records.push({ mode, type, oid, path });
  }
  return records;
}

async function inspectGitHub(repository) {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-skill-discovery-'));
  try {
    await git(['clone', '--no-checkout', '--depth', '1', '--filter=blob:none', '--', repository.url, scratch]);
    const tree = parseTree(await git(['ls-tree', '-r', '-z', 'HEAD'], scratch));
    const docs = tree.filter(file => file.type === 'blob' && (file.mode === '100644' || file.mode === '100755') && (file.path === 'SKILL.md' || file.path.endsWith('/SKILL.md'))).slice(0, MAX_FILES);
    const results = [];
    for (const doc of docs) {
      const metadata = frontmatter((await git(['show', `HEAD:${doc.path}`], scratch)).toString('utf8'));
      if (!metadata) continue;
      results.push({ id: `github:${repository.owner}/${repository.repo}:${doc.path}`, name: metadata.name, description: metadata.description, repository: `${repository.owner}/${repository.repo}`, path: doc.path.slice(0, -'SKILL.md'.length).replace(/\/$/, ''), source: 'github' });
    }
    return results;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function searchSkillsSh(query) {
  if (typeof query !== 'string' || !query.trim() || query.trim().length > MAX_QUERY) fail('搜索词不能为空且不能超过 100 个字符');
  const payload = await fetchJson(searchUrl(query.trim()));
  if (!Array.isArray(payload?.skills)) fail('skills.sh 返回了无效搜索结果');
  return payload.skills.slice(0, 100).flatMap(item => {
    if (!item || typeof item !== 'object' || typeof item.source !== 'string' || typeof item.skillId !== 'string' || typeof item.name !== 'string') return [];
    const parts = item.source.split('/');
    if (parts.length !== 2 || !parts.every(part => SAFE_SEGMENT.test(part)) || !safeRelativePath(item.skillId)) return [];
    const id = typeof item.id === 'string' ? item.id : `${item.source}/${item.skillId}`;
    return [{ id: `skillsh:${id}`, name: item.name, description: '', repository: item.source, path: item.skillId, source: 'skills.sh' }];
  });
}

/** 搜索 skills.sh，或扫描一个公开 GitHub 仓库中的 SKILL.md。 */
export async function searchSkills(source, query) {
  if (typeof source !== 'string') fail('技能来源无效');
  const kind = source.trim().toLowerCase();
  if (kind === 'skills.sh' || kind === 'skillsh') return searchSkillsSh(query);
  const repository = parseRepository(kind === 'github' ? query : source);
  const results = await inspectGitHub(repository);
  const needle = typeof query === 'string' && kind !== 'github' ? query.trim().toLowerCase() : '';
  return needle ? results.filter(item => `${item.name} ${item.description} ${item.path}`.toLowerCase().includes(needle)) : results;
}

function resolveSelection(selection) {
  if (!selection || typeof selection !== 'object' || typeof selection.source !== 'string' || typeof selection.repository !== 'string' || typeof selection.path !== 'string' || (selection.path !== '' && !safeRelativePath(selection.path))) fail('技能选择无效');
  if (selection.source === 'github') {
    const repo = parseRepository(selection.repository);
    return { kind: 'github', repo, skillPath: selection.path };
  }
  if (selection.source === 'skills.sh') {
    if (!selection.path) fail('skills.sh 来源路径无效');
    const parts = selection.repository.split('/');
    if (parts.length !== 2 || !parts.every(part => SAFE_SEGMENT.test(part))) fail('skills.sh 来源无效');
    return { kind: 'skills.sh', owner: parts[0], repo: parts[1], skillPath: selection.path };
  }
  fail('不支持的技能来源');
}

async function downloadSkillsSh(source) {
  const url = new URL(`${SKILLS_DOWNLOAD}/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/${encodeURIComponent(source.skillPath)}`);
  const payload = await fetchJson(url, MAX_SKILL_BYTES);
  if (!Array.isArray(payload?.files) || !payload.files.length || payload.files.length > MAX_FILES) fail('skills.sh 下载结果无效');
  return payload.files.map(file => {
    if (!file || typeof file.path !== 'string' || !safeRelativePath(file.path) || typeof file.contents !== 'string') fail('skills.sh 包含不安全文件路径');
    return { path: file.path, data: Buffer.from(file.contents, 'utf8') };
  });
}

async function readGitSkill(source) {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-skill-import-'));
  try {
    await git(['clone', '--no-checkout', '--depth', '1', '--filter=blob:none', '--', source.repo.url, scratch]);
    const root = source.skillPath ? `${source.skillPath}/` : '';
    const tree = parseTree(await git(['ls-tree', '-r', '-z', 'HEAD'], scratch));
    const selected = tree.filter(file => file.path.startsWith(root));
    if (!selected.some(file => file.path === `${root}SKILL.md`)) fail('所选目录没有 SKILL.md');
    if (selected.length > MAX_FILES) fail('技能文件数量过多');
    const entries = [];
    let total = 0;
    for (const file of selected) {
      const relative = file.path.slice(root.length);
      if (file.type !== 'blob' || (file.mode !== '100644' && file.mode !== '100755')) fail('技能目录包含符号链接或特殊文件');
      if (!safeRelativePath(relative)) fail('技能文件路径不安全');
      const data = await git(['show', `HEAD:${file.path}`], scratch);
      if (data.length > MAX_FILE_BYTES || (total += data.length) > MAX_SKILL_BYTES) fail('技能文件体积过大');
      entries.push({ path: relative, data });
    }
    return entries;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** 安全导入一个已发现的技能。发布仅通过同目录 rename 原子完成。 */
export async function importSkill(selection, destination, beforePublish = async () => {},
  commit = async (_name, publish) => publish()) {
  const source = resolveSelection(selection);
  if (typeof destination !== 'string' || !isAbsolute(destination)) fail('目标必须是绝对技能目录');
  if (typeof beforePublish !== 'function') fail('beforePublish 必须是函数');
  const entries = source.kind === 'github' ? await readGitSkill(source) : await downloadSkillsSh(source);
  const doc = entries.find(entry => entry.path === 'SKILL.md');
  if (!doc) fail('所选技能缺少 SKILL.md');
  const metadata = frontmatter(doc.data.toString('utf8'));
  if (!metadata) fail('SKILL.md 必须包含有效的 name 和 description');
  const parent = resolve(destination);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '..', '.dsh-skill-staging-'));
  const target = join(parent, metadata.name);
  try {
    for (const entry of entries) {
      if (!safeRelativePath(entry.path)) fail('技能文件路径不安全');
      const output = resolve(staging, ...entry.path.split('/'));
      if (!output.startsWith(`${staging}${sep}`)) fail('技能文件越过暂存目录');
      await mkdir(resolve(output, '..'), { recursive: true });
      await writeFile(output, entry.data, { flag: 'wx' });
    }
    await beforePublish(metadata.name);
    let published = false;
    try {
      await commit(metadata.name, async () => {
        await rename(staging, target);
        published = true;
      });
    } catch (error) {
      if (published) await rename(target, staging);
      throw error;
    }
    return { name: metadata.name };
  } finally { await rm(staging, { recursive: true, force: true }).catch(() => {}); }
}
