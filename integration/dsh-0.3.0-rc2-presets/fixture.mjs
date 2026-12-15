import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { boot, loadOverlayPatches, readPluginMeta } from '@deepseek-ai/dsh-app-boot'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as capabilityManager from '../../src/index.js'
import { inspectPreset, preview } from '../../src/host.js'
import { sdkDeclarations } from '../../src/accounting.js'
import { estimateTextTokens, measureInitialRequest } from '../../src/measurement.js'

const here = dirname(fileURLToPath(import.meta.url))
const home = await mkdtemp(resolve(here, '.tmp-dsh-0-3-0-rc2-presets-'))
let workspace
let ctx
let disposeAdapter
const handles = []

try {
  workspace = await mkdtemp(join(tmpdir(), 'dsh-0-3-0-rc2-agent-workspace-'))
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = join(home, 'agents')
  for (const [root, name, permissions] of [
    [join(home, 'skills'), 'fixture-global', ''],
    [join(workspace, '.dsh', 'skills'), 'fixture-project', 'user-invocable: true\n'],
    [join(workspace, '.dsh', 'skills'), 'fixture-manual', 'disable-model-invocation: true\nuser-invocable: true\n'],
  ]) {
    const directory = join(root, name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Summary for ${name}.\n${permissions}---\nBODY_${name}\n`)
  }
  const config = resolve(home, 'cordis.yml')
  await writeFile(config, '[]\n', 'utf8')
  const mcpControlFile = resolve(home, 'mcp-control.json')
  const mcpCallsFile = resolve(home, 'mcp-calls.txt')
  await writeFile(mcpControlFile, '{}\n', 'utf8')
  await writeFile(mcpCallsFile, '', 'utf8')
  const mcpServerPath = resolve(here, '../dsh-rc5/mcp-stdio-fixture.mjs')
  const mcpPlugin = (serverName = 'fixture_docs') => ({
    id: `fixture-mcp-${serverName}`,
    name: '@deepseek-ai/dsh-mcp-client',
    config: {
      serverName,
      transport: 'stdio',
      command: process.execPath,
      args: [mcpServerPath],
      env: { MCP_FIXTURE_CONTROL_FILE: mcpControlFile, MCP_FIXTURE_CALLS_FILE: mcpCallsFile },
      cwd: here,
      toolCallTimeoutMs: 5000,
      startupTimeoutMs: 8000,
      closeTimeoutMs: 2000,
      expandTemplates: false,
      failOnStartupError: true,
      reconnect: { enabled: false, initialDelayMs: 50, maxDelayMs: 100, maxAttempts: 1 },
    },
  })
  const windowsMode = process.env.DCM_WINDOWS_MCP_MODE
  const oldGate = process.env.DCM_WINDOWS_LEGACY === '1'
  const windowsEntry = windowsMode && import.meta.resolve(oldGate ? 'windows-mcp-legacy' : 'dsh-windows-mcp')
  const windowsSettings = { autoCheckUpdates: false, defaultGrant: windowsMode !== 'off', lazyTools: windowsMode !== 'direct' }
  const windowsNames = oldGate ? ['mcp__windows__lookup', 'mcp__windows__search', 'windows_desktop']
    : windowsMode === 'direct' ? ['mcp__windows__lookup', 'mcp__windows__search']
    : windowsMode === 'lazy' ? ['windows_desktop'] : []
  const windowsTools = ['mcp__windows__lookup', 'mcp__windows__search', 'windows_desktop']
  const windowsOverlay = windowsEntry ? [{ insert: [mcpPlugin('windows'), {
    id: 'fixture-windows-mcp', name: windowsEntry,
  }] }] : []
  if (windowsEntry) {
    assert.ok(['off', 'lazy', 'direct'].includes(windowsMode))
    await writeFile(resolve(home, 'dsh-windows-mcp.settings.json'), JSON.stringify({ plugin: windowsSettings }))
  }
  globalThis.__dshPresetFixtureCalls = []
  await writeFile(resolve(home, 'fixture-tools.mjs'), `
  const output = {
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    render: () => [],
  }
  export const name = 'fixture-tools'
  export const inject = ['tools']
  export function apply(ctx) {
    for (const name of ['fixture_enabled', 'fixture_disabled', 'fixture_conditional']) {
      ctx.tools.register({
        name,
        description: 'Deterministic DSH 0.3.0-rc.2 preset fixture tool.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output,
        execute: async () => {
          globalThis.__dshPresetFixtureCalls.push(name)
          return { ok: true }
        },
      }, name === 'fixture_conditional' ? { when: ({ agent, modelSelection }) =>
        !!agent.session.header.cwd && modelSelection.provider === 'fixture' } : undefined)
    }
  }
  `, 'utf8')
  const basePatch = loadOverlayPatches('fixture', resolve(here, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml'))
  const webPatch = loadOverlayPatches('fixture', resolve(here, 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml'))
  const cuaPatch = loadOverlayPatches('fixture', resolve(here, 'node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml'))
  // RC2 ships `!!js` platform expressions inside the CUA rows. The desktop loader evaluates them
  // when an entry activates, while boot overlay rows keep them inert, so mirror the evaluated
  // desktop composition here: interpolate the expressions and enable the ui-cua preference row
  // the way the desktop profile patch does.
  const evaluateJs = expression => new Function('process', `return (${expression})`)(process)
  const interpolateJs = value => {
    if (value === null || typeof value !== 'object') return value
    if (typeof value.__jsExpr === 'string') return evaluateJs(value.__jsExpr)
    if (Array.isArray(value)) return value.map(interpolateJs)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateJs(item)]))
  }
  const cuaRows = cuaPatch.flatMap(patch => (patch.insert ?? []).map(interpolateJs))
  for (const row of cuaRows) {
    if (row.id === 'ui-cua') row.config = { enabled: true }
  }
  const cuaOverlay = [{ insert: cuaRows }]
  const presetLayers = ['standard', 'ptc', 'minimal', 'cordis'].map(name => ({
    name,
    patches: loadOverlayPatches('fixture', resolve(here, `node_modules/@deepseek-ai/dsh-web-app/presets/${name}.patch.yml`)),
  }))
  for (const { name, patches } of presetLayers) {
    const declaration = patches.flatMap(patch => patch.insert ?? []).find(row => row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id === name)
    assert.ok(declaration, `${name}: shipped patch contains its real preset declaration`)
    declaration.config.plugins.push({ id: 'fixture-tools', name: './fixture-tools.mjs' }, mcpPlugin())
  }
  const presets = presetLayers.flatMap(({ patches }) => patches)
  const standard = presets.flatMap(patch => patch.insert ?? []).find(row => row.config?.id === 'standard')
  presets.push({ id: standard.id, config: {
    ...standard.config,
    plugins: standard.config.plugins.map(plugin => plugin.id === 'tool-fs'
      ? { ...plugin, config: { ...plugin.config, applyPatch: true } } : plugin),
  } })
  presets.push({ insert: [{
    id: 'preset-fixture-custom',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'custom',
      order: 5,
      plugins: [{ id: 'fixture-tools', name: './fixture-tools.mjs' }, mcpPlugin()],
    },
  }] })
  const transportOnly = [
    { id: 'webserver', disabled: true },
    { id: 'web-runtime', disabled: true },
    { id: 'connection', disabled: true },
  ]
  const capturedRequests = []
  const disabledTools = ['fixture_disabled', 'mcp__fixture_docs__lookup']
  const expectedExecutions = []
  let expectedAgentRequests = 0

  function verifyTypeScriptSdkParser() {
    const typeScriptSdk = renderToolsSdk([
      { name: 'lookup', description: 'Find a value by key.', parameters: {
        type: 'object', properties: { query: {
          type: 'object', properties: { phrase: { type: 'string' } }, required: ['phrase'], additionalProperties: false,
        } }, required: ['query'], additionalProperties: false,
      }, output: {
        type: 'object', properties: { value: {
          type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false,
        } }, required: ['value'], additionalProperties: false,
      } },
      { name: 'mcp__fixture_docs__search', description: 'Search the fixture documents.', parameters: {
        type: 'object', properties: { phrase: { type: 'string' } }, required: ['phrase'], additionalProperties: false,
      }, output: {
        type: 'object', properties: { hits: { type: 'array', items: { type: 'string' } } }, required: ['hits'], additionalProperties: false,
      } },
      { name: 'odd-name', description: 'Exercise quoted TypeScript declarations for exotic names.', parameters: {
        type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false,
      } },
    ])
    const typeScriptDeclarations = sdkDeclarations(typeScriptSdk, new Map([
      ['lookup', 'builtin'], ['mcp__fixture_docs__search', 'mcp'], ['odd-name', 'plugin'],
    ]))
    const expectedTypeScriptNames = ['lookup', 'mcp__fixture_docs__search', 'odd-name']
    assert.deepEqual([...new Set(typeScriptDeclarations.map(item => item.name))].sort(), expectedTypeScriptNames,
      'the PTC budget parser recognizes SDK properties and exotic tool names from the pinned TypeScript renderer')
    assert.ok(typeScriptDeclarations.every(item => typeScriptSdk.includes(item.text)),
      'per-tool TypeScript input and output fragments come from the rendered SDK text')
    const typeScriptNames = [...new Set(typeScriptDeclarations.map(item => item.name))]
    const typeScriptMeasured = measureInitialRequest({
      request: { header: { reason: 'initial', startsSeries: true }, turn: 0, step: 0 },
      tools: [
        ...typeScriptNames.map(name => ({
          name,
          source: name === 'lookup' ? 'dsh' : name === 'mcp__fixture_docs__search' ? 'mcp' : 'plugin',
          mode: 'ptc',
        })),
        { name: 'run_code', source: 'dsh', mode: 'run-code', schema: { name: 'run_code' } },
      ],
      ptcSdk: { text: typeScriptSdk, declarations: typeScriptDeclarations },
    })
    assert.equal(typeScriptMeasured.ptc.sdkTokens, estimateTextTokens(typeScriptSdk), 'the TypeScript SDK section is measured once')
    assert.equal(typeScriptMeasured.ptc.sharedTokens
      + Object.values(typeScriptMeasured.ptc.tools).reduce((total, tokens) => total + tokens, 0),
    typeScriptMeasured.ptc.sdkTokens, 'TypeScript per-tool attribution and shared text partition the SDK total')
    assert.ok(expectedTypeScriptNames.every(name => typeScriptMeasured.ptc.tools[name] > 0),
      'each TypeScript SDK tool receives per-tool token attribution')
    assert.deepEqual(typeScriptMeasured.ptcToolAttribution, {
      mcpTokens: typeScriptMeasured.ptc.tools['mcp__fixture_docs__search'],
      dshTokens: typeScriptMeasured.ptc.tools.lookup,
      pluginTokens: typeScriptMeasured.ptc.tools['odd-name'],
      unknownTokens: 0,
    }, 'TypeScript per-tool source attribution follows the conservative supplied source map')
    assert.equal(typeScriptMeasured.totals.agentCapabilityTokens,
      typeScriptMeasured.ptc.sdkTokens + typeScriptMeasured.nativeTools.runCodeTokens,
    'PTC capability totals include the SDK once and keep run_code separate')
  }

  class FixtureAdapter extends LlmAdapter {
    async *stream(options) {
      capturedRequests.push({
        provider: options.provider,
        model: options.model,
        messages: structuredClone(options.messages),
        tools: structuredClone(options.tools ?? []),
      })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 1234, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  function assertCapturedRequest(presetId, request, turn) {
    assert.equal(request.provider, 'fixture', `${presetId} turn ${turn}: provider route is captured`)
    assert.equal(request.model, 'fixture', `${presetId} turn ${turn}: selected model is captured`)
    const names = request.tools.map(tool => tool.name)
    if (presetId === 'ptc') {
      assert.deepEqual(names, ['run_code'], `${presetId} turn ${turn}: the actual request exposes only run_code`)
      const messageText = JSON.stringify(request.messages)
      assert.ok(messageText.includes('fixture_enabled'), `${presetId} turn ${turn}: actual request messages declare the enabled PTC SDK binding`)
      assert.ok(!messageText.includes('fixture_disabled'), `${presetId} turn ${turn}: actual request messages omit the disabled PTC SDK binding`)
      assert.ok(messageText.includes('mcp__fixture_docs__search'), `${presetId} turn ${turn}: actual request messages declare the enabled stdio MCP SDK binding`)
      assert.ok(!messageText.includes('mcp__fixture_docs__lookup'), `${presetId} turn ${turn}: actual request messages omit the disabled stdio MCP SDK binding`)
    } else {
      assert.ok(names.includes('fixture_enabled'), `${presetId} turn ${turn}: actual request declares the enabled tool`)
      assert.ok(!names.includes('fixture_disabled'), `${presetId} turn ${turn}: actual request omits the disabled tool`)
      assert.ok(names.includes('mcp__fixture_docs__search'), `${presetId} turn ${turn}: actual request declares the enabled stdio MCP schema`)
      assert.ok(!names.includes('mcp__fixture_docs__lookup'), `${presetId} turn ${turn}: actual request omits the disabled stdio MCP schema`)
    }
  }

  function capturedRequestText(request) {
    return (request.messages ?? []).map(message => {
      if (typeof message.content === 'string') return message.content;
      if (!Array.isArray(message.content)) return '';
      return message.content.map(block => typeof block === 'string'
        ? block : typeof block?.text === 'string' ? block.text : '').join('\n');
    }).join('\n');
  }

  function capturedPtcSdkNames(request) {
    const text = capturedRequestText(request);
    const names = new Set();
    for (const match of text.matchAll(/interface Tool(?:Args|Output)Map \{([\s\S]*?)\n\}/g)) {
      for (const line of match[1].split('\n')) {
        const field = /^  (?:\"((?:[^\"\\]|\\.)*)\"|([A-Za-z_$][\w$]*)):\s/.exec(line);
        if (!field) continue;
        names.add(field[1] === undefined ? field[2] : JSON.parse('\"' + field[1] + '\"'));
      }
    }
    return [...names].sort();
  }

  const isAgentRequest = request => request.tools.some(tool => tool.name === 'run_code' || tool.name === 'fixture_enabled' || tool.name === 'mcp__fixture_docs__search')

  verifyTypeScriptSdkParser()
  const meta = readPluginMeta('@crocketc/dsh-capability-manager', new URL('../../package.json', import.meta.url).href)
  assert.equal(meta?.description?.zh, '按 Agent 预设管理工具与技能开关，查看新会话首个模型请求的上下文占用。')
  assert.match(meta.description.en, /first model request/)
  const freshAgentSettings = [
    { id: 'agent-default-model', config: { provider: 'fixture', model: 'fixture' } },
    { id: 'agent-team', config: { defaultEnabled: process.env.DCM_TEAM_OFF !== '1' } },
  ]
  ctx = await boot('fixture', config, [...basePatch, ...webPatch, ...cuaOverlay, ...transportOnly, ...presets, ...windowsOverlay, ...freshAgentSettings], undefined, pathToFileURL(here + '/').href)
  disposeAdapter = ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
  assert.ok(ctx.agentPresets, 'the RC2 preset registry plugin is mounted')
  const presetRows = await ctx.agentPresets.list()
  const ids = presetRows.map(preset => preset.id).sort()
  assert.deepEqual(ids, ['cordis', 'custom', 'minimal', 'ptc', 'standard'])
  let route
  const connectionFixture = await ctx.plugin(scoped => {
    scoped.provide('connection', { fetch: { register: entry => {
      if (entry.path === '/api/dsh-capability-manager') route = entry.fetch
      return () => {}
    } } })
    scoped.provide('pluginManager', { listBundles: async () => [] })
  })
  const capabilityPlugin = await ctx.plugin(capabilityManager)
  assert.equal(typeof route, 'function', `missing services: ${capabilityManager.inject.filter(service => !ctx.get(service)).join(', ')}`)
  const post = async body => {
    const response = await route(new Request('http://localhost/api/dsh-capability-manager', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-capability-manager': '1' },
      body: JSON.stringify(body),
    }))
    const state = await response.json()
    assert.equal(response.status, 200, JSON.stringify(state))
    return state
  }
  try {
    const budgetWorkspace = await ctx.workspaceRegistry.create(workspace, 'Fixture')
    const workspaceId = budgetWorkspace.id
    const fetchOff = process.env.DCM_FETCH_OFF === '1'
    if (fetchOff) ctx.web.fetchReady = async () => false
    for (const presetId of ids) {
      const disabledSkills = presetId === 'standard' || presetId === 'ptc' ? ['fixture-project'] : []
      const savedState = await post({ action: 'save', presetId, workspaceId, draft: {
        disabledTools, enabledTools: [], disabledSkills, enabledSkills: [],
      } })
      assert.deepEqual(savedState.policy.disabledTools, disabledTools)
      assert.deepEqual(savedState.policy.disabledSkills, disabledSkills)
      if (disabledSkills.length) {
        const locked = await post({ action: 'save', presetId, workspaceId, draft: {
          disabledTools: [...disabledTools, 'skill'], enabledTools: [], disabledSkills: [], enabledSkills: [],
        } })
        assert.deepEqual(locked.policy.disabledSkills, disabledSkills)
        assert.deepEqual(locked.budget.skillNames, [])
        const restored = await post({ action: 'save', presetId, workspaceId, draft: { ...locked.policy, disabledTools } })
        assert.deepEqual(restored.policy.disabledSkills, disabledSkills)
        assert.ok(restored.budget.skillNames.includes('fixture-global'), 'loader restoration restores the catalog')
        assert.ok(!restored.budget.skillNames.includes('fixture-project'))
      }
      const nativePreview = await post({ action: 'state', presetId, workspaceId })
      const previewNames = [...nativePreview.budget.toolNames].sort()
      if (presetId === 'ptc' || presetId === 'standard') {
        const draft = await post({ action: 'state', presetId, workspaceId, draft: {
          ...nativePreview.policy, disabledTools: ['web_fetch'], enabledTools: disabledTools,
        } })
        assert.ok(disabledTools.every(name => draft.budget.toolNames.includes(name)))
        assert.ok(!draft.budget.toolNames.includes('web_fetch'))
      }
      if (['ptc', 'standard', 'cordis'].includes(presetId)) assert.equal(previewNames.includes('web_fetch'), !fetchOff, presetId)
      const sessionId = `session-${randomUUID()}`
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspace, agentPreset: presetId },
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async scope => { await ctx.agentPresets.mount(scope, presetId) },
      })
      handles.push(handle)
      await budgetWorkspace.attachSession(sessionId)
      const agent = handle.agent
      assert.equal(ctx.agentPresets.composedPreset(agent.ctx), presetId, `${presetId}: the actual Agent joined this registry composition`)
      const firstTurnStart = capturedRequests.length
      agent.followup({ content: [{ type: 'text', text: `Inspect ${presetId} request composition.` }], source: { kind: 'user' } })
      await agent.whenIdle()
      expectedAgentRequests += 1
      const firstTurnAgentRequests = capturedRequests.slice(firstTurnStart).filter(isAgentRequest)
      assert.equal(firstTurnAgentRequests.length, 1, `${presetId}: first followup produces exactly one tool-bearing Agent request`)
      assert.equal(capturedRequests.filter(isAgentRequest).length, expectedAgentRequests, `${presetId}: captured first requests reach ${expectedAgentRequests} across the preset Agents exercised so far`)
      assertCapturedRequest(presetId, firstTurnAgentRequests[0], 1)
      const firstRequestMessages = JSON.stringify(firstTurnAgentRequests[0].messages)
      const catalogBlocks = [...firstRequestMessages.matchAll(/<available_skills>(.*?)<\/available_skills>/g)]
      const capturedSkillNames = [...new Set(catalogBlocks.flatMap(([, block]) =>
        [...block.matchAll(/- `([a-z0-9-]+)`:/g)].map(match => match[1])))].sort()
      assert.deepEqual(capturedSkillNames, [...nativePreview.budget.skillNames].sort(), `${presetId}: first request skill names`)
      assert.equal(capturedSkillNames.length, nativePreview.budget.categoryCounts.skill)
      assert.doesNotMatch(firstRequestMessages, /BODY_fixture-/)
      if (nativePreview.supportsSkills) {
        assert.ok(nativePreview.skills.some(skill => skill.name === 'fixture-manual' && !skill.available), `${presetId}: discovered manual-only skill is locked`)
      }
      if (presetId !== 'ptc') {
        const capturedNames = firstTurnAgentRequests[0].tools.map(tool => tool.name).sort()
        assert.deepEqual(previewNames, capturedNames, presetId)
      }
      if (presetId === 'ptc') {
        const request = firstTurnAgentRequests[0]
        const sdkNames = capturedPtcSdkNames(request)
        const budgetSdkNames = previewNames.filter(name => name !== 'run_code')
        assert.deepEqual(budgetSdkNames, sdkNames, 'PTC preview bindings')
        assert.deepEqual(request.tools.map(tool => tool.name), ['run_code'],
          'the request header carries the fixed outer run_code schema separately')
        assert.equal(nativePreview.tools.filter(tool => tool.name === 'run_code' && tool.requestable).length, 1,
          'the PTC budget reports exactly one fixed run_code entry')
      }
      const { actual } = await post({ action: 'actual', workspaceId, sessionId })
      assert.deepEqual((await post({ action: 'state', presetId, workspaceId, sessionId })).budget, nativePreview.budget)
      assert.equal(actual?.inputTokens, 1234, `${presetId}: actual record retains reported input usage`)
      assert.equal(actual.provider, 'fixture')
      assert.equal(actual.model, 'fixture')
      assert.deepEqual([...actual.budget.toolNames].sort(), previewNames, presetId)
      assert.deepEqual([...actual.budget.skillNames].sort(), capturedSkillNames)
      assert.equal(actual.budget.categoryCounts.runCode, presetId === 'ptc' ? 1 : 0)
      if (presetId === 'ptc') {
        assert.ok(capturedPtcSdkNames(firstTurnAgentRequests[0]).includes('cua'), `${presetId}: the RC2 graduated CUA binding appears in the PTC SDK`)
        const cuaRow = actual.budget.toolRows.find(tool => tool.name === 'cua')
        assert.ok(cuaRow, `${presetId}: the settled record budgets the cua binding`)
        assert.equal(cuaRow.group, 'builtin', `${presetId}: the cua binding attributes to the official builtin group`)
        assert.equal(cuaRow.provider, '@deepseek-ai/dsh-cua', `${presetId}: the cua binding provider is the graduated package`)
      } else {
        assert.ok(firstTurnAgentRequests[0].tools.some(tool => tool.name === 'cua_run_code'), `${presetId}: RC2 CUA program mode adds the cua_run_code executor to native requests`)
        const cuaRow = actual.budget.toolRows.find(tool => tool.name === 'cua_run_code')
        assert.ok(cuaRow, `${presetId}: the settled record budgets the cua_run_code executor`)
        assert.equal(cuaRow.group, 'builtin', `${presetId}: the cua_run_code executor attributes to the official builtin group`)
      }
      const captured = firstTurnAgentRequests[0]
      for (const schema of captured.tools) {
        const row = actual.budget.toolRows.find(tool => tool.name === schema.name)
        assert.equal(row?.tokens, estimateTextTokens(JSON.stringify(schema)) + 4, `${presetId}: ${schema.name} uses the captured schema`)
        const estimate = nativePreview.budget.toolRows.find(tool => tool.name === schema.name)
        if (estimate) assert.equal(estimate.tokens, row.tokens)
      }
      assert.equal(actual.budget.toolRows.find(tool => tool.name === 'mcp__fixture_docs__search')?.provider, 'fixture_docs')
      assert.equal(actual.budget.toolRows.find(tool => tool.name === 'mcp__fixture_docs__search')?.evidence, 'mcp-bridge')
      for (const name of windowsNames) {
        const row = actual.budget.toolRows.find(tool => tool.name === name)
        const estimated = nativePreview.budget.toolRows.find(tool => tool.name === name)
        assert.equal(row?.provider, name.startsWith('mcp__') ? 'windows' : 'dsh-windows-mcp')
        assert.equal(estimated?.provider, row.provider)
      }
      if (presetId === 'ptc') {
        const sdkNames = capturedPtcSdkNames(firstTurnAgentRequests[0])
        const sdkBlock = captured.messages.flatMap(message => Array.isArray(message.content)
          ? message.content.map(block => block.text)
          : [message.content]).find(text => text?.includes('interface ToolArgsMap'))
        const sdkStart = sdkBlock?.indexOf('## Writing code for run_code')
        assert.ok(sdkStart >= 0, 'captured system prompt includes the RC2 SDK section')
        const sdk = sdkBlock
        const tokensByName = new Map()
        let cursor = 0
        for (const { name, text } of sdkDeclarations(sdk)) {
          const start = sdk.indexOf(text, cursor)
          assert.ok(start >= cursor, `captured SDK declaration for ${name}`)
          cursor = start + text.length
          const tokens = estimateTextTokens(sdk.slice(0, cursor)) - estimateTextTokens(sdk.slice(0, start))
          tokensByName.set(name, (tokensByName.get(name) ?? 0) + tokens)
        }
        for (const name of sdkNames) {
          const tokens = tokensByName.get(name)
          assert.equal(actual.budget.toolRows.find(tool => tool.name === name)?.tokens, tokens, `${name}: captured SDK declaration allocation`)
          assert.equal(nativePreview.budget.toolRows.find(tool => tool.name === name)?.tokens, tokens, name)
        }
        assert.equal(actual.budget.categoryCounts.tool + actual.budget.categoryCounts.mcp, sdkNames.length,
          'the settled first-request record counts exactly the PTC SDK declarations')
        assert.equal(actual.budget.count, sdkNames.length + actual.budget.categoryCounts.skill + 1,
          'the settled PTC count adds skill rows and one separate run_code entry')
        assert.equal(actual.budget.total, actual.budget.breakdown.reduce((total, row) => total + row.tokens, 0),
          'provider-reported input usage is not included in estimated injection rows')
      }
      const model = { provider: 'fixture', model: 'fixture' }
      const lease = await ctx.agentPresets.acquireScope(presetId)
      try {
        const facts = await inspectPreset(ctx, lease.key, workspace, model, windowsSettings)
        const estimate = await preview(ctx, facts, {
          disabledTools, disabledSkills: [], importedSkills: [],
        }, [], sdkDeclarations, oldGate ? new Map([['windows_desktop', { version: '0.2.19' }]]) : undefined)
        const request = firstTurnAgentRequests[0]
        if (presetId === 'standard') {
          const schema = request.tools.find(tool => tool.name === 'apply_patch')
          assert.ok(schema, 'the built-in preset override adds apply_patch to the captured request')
          assert.ok(estimate.tools.some(tool => tool.name === schema.name && tool.defaultEnabled))
          assert.ok(estimate.measured.toolRows.some(tool => tool.name === schema.name && tool.tokens > 0))
        }
        if (windowsEntry) {
          const declared = presetId === 'ptc'
            ? windowsTools.filter(name => JSON.stringify(request.messages).includes(name))
            : request.tools.map(tool => tool.name).filter(name => windowsTools.includes(name))
          assert.deepEqual(declared.sort(), windowsNames, `${presetId}: actual Windows declarations in ${windowsMode} mode`)
          assert.deepEqual(estimate.measured.toolRows.map(tool => tool.name).filter(name => windowsTools.includes(name)).sort(), windowsNames)
          assert.ok(estimate.tools.filter(tool => windowsTools.includes(tool.name)).every(tool => !tool.available))
        }
      } finally {
        await lease[Symbol.asyncDispose]()
      }
      const secondTurnStart = capturedRequests.length
      const gestures = disabledSkills.length ? ' /fixture-project /fixture-manual' : ''
      agent.followup({ content: [{ type: 'text', text: `Check ${presetId} request composition again.${gestures}` }], source: { kind: 'user' } })
      await agent.whenIdle()
      expectedAgentRequests += 1
      const secondTurnAgentRequests = capturedRequests.slice(secondTurnStart).filter(isAgentRequest)
      assert.equal(secondTurnAgentRequests.length, 1, `${presetId}: second followup produces exactly one tool-bearing Agent request`)
      assert.equal(capturedRequests.filter(isAgentRequest).length, expectedAgentRequests, `${presetId}: captured requests reach ${expectedAgentRequests} across the preset Agents exercised so far`)
      assertCapturedRequest(presetId, secondTurnAgentRequests[0], 2)
      if (gestures) {
        const messages = JSON.stringify(secondTurnAgentRequests[0].messages)
        assert.match(messages, /BODY_fixture-project/, `${presetId}: manual invocation loads the disabled skill`)
        assert.match(messages, /BODY_fixture-manual/, `${presetId}: manual invocation loads a manual-only skill`)
      }
      const root = ctx.tools.selectRoot(agent)
      const ptcBindings = typeof root.bindings === 'function' ? root.bindings(agent) : []
      const declared = name => {
        const definition = ctx.tools.get(name, agent) ?? ptcBindings.find(tool => tool.name === name)
        return definition !== undefined && (ctx.tools.getAll(agent).includes(definition) || ptcBindings.some(tool => tool.name === name))
      }
      assert.ok(declared('fixture_enabled'), `${presetId}: ON tool resolves at the execution lookup`)
      assert.equal(declared('fixture_disabled'), false, `${presetId}: OFF tool is unavailable at the execution lookup`)
      assert.ok(declared('mcp__fixture_docs__search'), `${presetId}: ON stdio MCP schema resolves for this Agent`)
      assert.equal(declared('mcp__fixture_docs__lookup'), false, `${presetId}: OFF stdio MCP schema is unavailable at this Agent's execution lookup`)
      const toolStep = ToolStep.capture(ctx.tools, agent)
      const assembly = await ctx.systemPrompt.assemble({ scope: agent, toolStep })
      const execute = (name, args = {}) => ctx.tools.execute({
        calls: [{ id: `fixture-${presetId}-${name}-${randomUUID()}`, name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        agent,
        toolStep,
      })
        if (disabledSkills.length) {
          const invoke = name => presetId === 'ptc'
            ? execute('run_code', { code: `inspect(await tools.skill({"name": "${name}"}))`, description: 'Load fixture skill' })
            : execute('skill', { name })
          const blockedSkill = await invoke('fixture-project')
          assert.equal(blockedSkill.results[0].result.isError, true, `${presetId}: model dispatch denies the disabled skill`)
          assert.doesNotMatch(JSON.stringify(blockedSkill.results[0].result), /BODY_fixture-project/)
          const enabledSkill = await invoke('fixture-global')
          assert.equal(enabledSkill.results[0].result.isError, false, `${presetId}: model dispatch admits the enabled skill: ${JSON.stringify(enabledSkill.results[0].result)}`)
          assert.match(JSON.stringify(enabledSkill.results[0].result), /BODY_fixture-global/)
        }
        if (windowsEntry && presetId === 'standard') {
          for (const name of windowsTools) {
            assert.equal(declared(name), windowsNames.includes(name), `${windowsMode}: ${name} dispatch admission`)
          }
          const search = 'mcp__windows__search'
          const result = await execute(search)
          assert.equal(result.results[0].result.isError, windowsMode !== 'direct')
          if (windowsMode === 'lazy' && !oldGate) {
            const reveal = await execute('windows_desktop', { names: [search] })
            assert.equal(reveal.results[0].result.isError, false)
            assert.ok(ctx.tools.get(search, agent), 'the next step admits the revealed bridge schema')
          }
        }
        await writeFile(mcpCallsFile, '', 'utf8')
        if (presetId === 'ptc') {
          assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'], `${presetId}: request transports tool calls through run_code`)
          const sdk = assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
          assert.ok(sdk.includes('fixture_enabled'), `${presetId}: PTC SDK declares the enabled tool`)
          assert.ok(!sdk.includes('fixture_disabled'), `${presetId}: PTC SDK omits the disabled tool`)
          assert.ok(JSON.stringify(secondTurnAgentRequests[0].messages).includes(JSON.stringify(sdk).slice(1, -1)), 'captured request includes the rendered SDK')
          const enabled = await execute('run_code', { code: 'await tools.fixture_enabled({})', description: 'Call enabled fixture tool' })
          assert.equal(enabled.results[0].result.isError, false, `${presetId}: actual PTC executor runs the ON tool via run_code`)
          expectedExecutions.push('fixture_enabled')
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: only the ON PTC binding reached its tool body`)
          const disabled = await execute('run_code', { code: 'await tools.fixture_disabled({})', description: 'Attempt disabled fixture tool' })
          assert.equal(disabled.results[0].result.isError, true, `${presetId}: actual PTC executor rejects an OFF SDK binding`)
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: the OFF PTC binding never reached its tool body`)
          const enabledMcp = await execute('run_code', { code: 'await tools.mcp__fixture_docs__search({})', description: 'Call enabled stdio MCP tool' })
          assert.equal(enabledMcp.results[0].result.isError, false, `${presetId}: actual PTC executor calls the enabled stdio MCP tool`)
          const disabledMcp = await execute('run_code', { code: 'await tools.mcp__fixture_docs__lookup({})', description: 'Attempt disabled stdio MCP tool' })
          assert.equal(disabledMcp.results[0].result.isError, true, `${presetId}: actual PTC executor rejects the disabled stdio MCP binding`)
        } else {
          assert.ok(assembly.tools.some(tool => tool.name === 'fixture_enabled'), `${presetId}: request declares the enabled tool`)
          assert.ok(!assembly.tools.some(tool => tool.name === 'fixture_disabled'), `${presetId}: request omits the disabled tool`)
          assert.deepEqual(secondTurnAgentRequests[0].tools, assembly.tools, `${presetId}: captured schemas match the host assembly`)
          const enabled = await execute('fixture_enabled')
          assert.equal(enabled.results[0].result.isError, false, `${presetId}: actual native executor runs the ON tool`)
          expectedExecutions.push('fixture_enabled')
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: only the ON native tool reached its body`)
          const disabled = await execute('fixture_disabled')
          assert.equal(disabled.results[0].result.isError, true, `${presetId}: actual native executor denies the OFF tool`)
          assert.deepEqual(globalThis.__dshPresetFixtureCalls, expectedExecutions, `${presetId}: the OFF native tool never reached its body`)
          const enabledMcp = await execute('mcp__fixture_docs__search')
          assert.equal(enabledMcp.results[0].result.isError, false, `${presetId}: actual native executor calls the enabled stdio MCP tool`)
          assert.match(JSON.stringify(enabledMcp.results[0].result), /called:search/, `${presetId}: ON MCP execution reaches the real stdio server`)
          const disabledMcp = await execute('mcp__fixture_docs__lookup')
          assert.equal(disabledMcp.results[0].result.isError, true, `${presetId}: actual native executor denies the OFF stdio MCP tool`)
        }
        const mcpCalls = await readFile(mcpCallsFile, 'utf8')
        assert.match(mcpCalls, /search\n/, `${presetId}: the enabled MCP execution reaches the stdio server`)
        assert.doesNotMatch(mcpCalls, /lookup/, `${presetId}: the disabled MCP execution never reaches the stdio server`)
    }
    const enabled = await post({ action: 'save', presetId: 'standard', draft: {
      disabledTools: [], enabledTools: disabledTools, disabledSkills: [], enabledSkills: [],
    } })
    assert.deepEqual(enabled.policy.enabledTools, disabledTools)
    const handle = await ctx.agents.create({
      sessionId: `session-${randomUUID()}`,
      meta: { cwd: ctx.workingDirectory.defaultDirectory, agentPreset: 'standard' },
      agentOptions: { provider: 'fixture', model: 'fixture' },
      setup: async scope => { await ctx.agentPresets.mount(scope, 'standard') },
    })
    handles.push(handle)
    const agent = handle.agent
    const start = capturedRequests.length
    agent.followup({ content: [{ type: 'text', text: 'Check the re-enabled tools.' }], source: { kind: 'user' } })
    await agent.whenIdle()
    const requests = capturedRequests.slice(start).filter(isAgentRequest)
    assert.equal(requests.length, 1)
    assert.ok(disabledTools.every(name => requests[0].tools.some(tool => tool.name === name)))
    assert.deepEqual([...enabled.budget.toolNames].sort(), requests[0].tools.map(tool => tool.name).sort(),
    'pre-session budget entries remain in the actual request')
    const signal = new AbortController().signal
    const result = await ctx.tools.execute({
      agent, signal,
      calls: disabledTools.map(name => ({ id: randomUUID(), name, arguments: '{}' })),
    })
    assert.equal(result.results.length, disabledTools.length)
    assert.ok(result.results.every(row => !row.result.isError), 're-enabled tools execute in the new session')
    expectedAgentRequests += 1

    const restoredPtc = await post({ action: 'save', presetId: 'ptc', workspaceId, draft: {
      disabledTools: fetchOff ? [] : ['web_fetch'], enabledTools: disabledTools, disabledSkills: [], enabledSkills: [],
    } })
    const ptc = await ctx.agents.create({
      sessionId: `session-${randomUUID()}`, meta: { cwd: workspace, agentPreset: 'ptc' },
      agentOptions: { provider: 'fixture', model: 'fixture' },
      setup: async scope => { await ctx.agentPresets.mount(scope, 'ptc') },
    })
    handles.push(ptc)
    ptc.agent.followup({ content: [{ type: 'text', text: 'Check restored SDK bindings.' }], source: { kind: 'user' } })
    await ptc.agent.whenIdle()
    const restoredNames = capturedPtcSdkNames(capturedRequests.filter(isAgentRequest).at(-1))
    assert.deepEqual(restoredNames, restoredPtc.budget.toolNames.filter(name => name !== 'run_code').sort())
    assert.ok(!restoredNames.includes('web_fetch') && disabledTools.every(name => restoredNames.includes(name)))
    const restoredResult = await ctx.tools.execute({
      agent: ptc.agent, signal, toolStep: ToolStep.capture(ctx.tools, ptc.agent),
      calls: [{ id: randomUUID(), name: 'run_code', arguments: JSON.stringify({
        code: 'await tools.fixture_disabled({}); await tools.mcp__fixture_docs__lookup({})',
        description: 'Check restored PTC tools',
      }) }],
    })
    assert.equal(restoredResult.results[0].result.isError, false)
    expectedAgentRequests += 1
  } finally {
    await capabilityPlugin.dispose()
    await connectionFixture.dispose()
  }
  assert.equal(expectedAgentRequests, ids.length * 2 + 2, 'two requests per preset plus restored standard and PTC Agents')
  assert.equal(capturedRequests.filter(isAgentRequest).length, expectedAgentRequests)
  console.log(`rc.2 real preset Agent request + execution composition passed for ${ids.length} presets (${expectedAgentRequests} Agent requests):`, ids.join(', '))
} finally {
  try {
    for (const handle of handles.reverse()) await handle.dispose()
    disposeAdapter?.()
    await ctx?.fiber.dispose()
  } finally {
    try {
      if (workspace) await rm(workspace, { recursive: true, force: true })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
}
