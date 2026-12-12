import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importSkill, searchSkills } from '../src/discovery.js';

const originalFetch = globalThis.fetch;

test('skills.sh search maps official catalog results to discovery candidates', async t => {
  globalThis.fetch = async url => {
    assert.match(String(url), /^https:\/\/skills\.sh\/api\/search\?q=react$/);
    return new Response(JSON.stringify({ skills: [{ id: 'vercel-labs/agent-skills/react-best-practices', source: 'vercel-labs/agent-skills', skillId: 'react-best-practices', name: 'React Best Practices' }, { source: '../bad', skillId: '../bad', name: 'Bad' }] }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const results = await searchSkills('skills.sh', 'react');
  assert.deepEqual(results, [{ id: 'skillsh:vercel-labs/agent-skills/react-best-practices', name: 'React Best Practices', description: '', repository: 'vercel-labs/agent-skills', path: 'react-best-practices', source: 'skills.sh' }]);
});

test('import validates content, awaits policy callback, then atomically publishes', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-discovery-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  globalThis.fetch = async url => {
    assert.match(String(url), /^https:\/\/skills\.sh\/api\/download\/owner\/repo\/safe-skill$/);
    return new Response(JSON.stringify({ files: [
      { path: 'SKILL.md', contents: '---\nname: safe-skill\ndescription: A useful test skill\n---\nBody' },
      { path: 'examples/demo.txt', contents: 'hello' },
    ] }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  let published = false;
  const result = await importSkill({ source: 'skills.sh', repository: 'owner/repo', path: 'safe-skill' }, parent, async name => {
    assert.equal(name, 'safe-skill');
    await assert.rejects(readFile(join(parent, name, 'SKILL.md')));
    assert.deepEqual(await readdir(parent), [], 'staging must stay outside the skill scanner')
    published = true;
  });
  assert.equal(published, true);
  assert.deepEqual(result, { name: 'safe-skill' });
  assert.equal(await readFile(join(parent, 'safe-skill', 'examples', 'demo.txt'), 'utf8'), 'hello');
  assert.deepEqual((await readdir(parent)).sort(), ['safe-skill']);
});

test('failed policy callback leaves no host-visible skill directory', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-discovery-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  globalThis.fetch = async () => new Response(JSON.stringify({ files: [{ path: 'SKILL.md', contents: '---\nname: denied-skill\ndescription: test\n---\n' }] }), { status: 200 });
  t.after(() => { globalThis.fetch = originalFetch; });
  await assert.rejects(importSkill({ source: 'skills.sh', repository: 'owner/repo', path: 'safe-skill' }, parent, async () => { throw new Error('policy denied'); }), /policy denied/);
  assert.deepEqual(await readdir(parent), []);
});

test('rejects unsafe repository and skills.sh paths before downloading', async () => {
  await assert.rejects(searchSkills('github', 'https://github.com.evil/owner/repo'), /精确的 GitHub|公开 GitHub/);
  await assert.rejects(importSkill({ source: 'skills.sh', repository: 'owner/repo', path: '../escape' }, 'C:\\skills'), /选择无效/);
});
