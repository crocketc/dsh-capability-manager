import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTextTokens, measureInitialRequest } from '../src/measurement.js';

const initialRequest = { header: { reason: 'initial', startsSeries: true }, turn: 0, step: 0 };

test('estimates prompt provenance and keeps workspace skill catalog as a subset', () => {
  const result = measureInitialRequest({
    request: initialRequest,
    promptParts: [
      { kind: 'base-system', text: 'abcdefgh' },
      { kind: 'automatic', text: 'abcd' },
      { kind: 'skill-catalog', text: 'abcdefgh', workspace: true },
      { kind: 'tool-prompt', text: 'abcd' },
    ],
  });
  assert.deepEqual(result.prompt, {
    baseSystemTokens: 2,
    automaticTokens: 1,
    skillCatalogTokens: 2,
    workspaceSkillCatalogTokens: 2,
    toolPromptTokens: 1,
    otherTokens: 0,
  });
  assert.equal(result.totals.agentCapabilityTokens, 3);
  assert.equal(result.totals.estimatedTotalTokens, 6);
});

test('counts the actual PTC SDK section once and partitions shared and item text additively', () => {
  const itemA = 'toolA: string;';
  const itemB = 'toolB: number;';
  const sdkText = `shared template\n${itemA}\n${itemB}\nend`;
  const result = measureInitialRequest({
    request: initialRequest,
    ptcSdk: { text: sdkText, declarations: [
      { name: 'toolA', text: itemA, source: 'mcp' },
      { name: 'toolB', text: itemB, source: 'plugin' },
    ] },
    tools: [
      { name: 'toolA', source: 'mcp', mode: 'ptc' },
      { name: 'toolB', source: 'plugin', mode: 'ptc' },
      { name: 'run_code', source: 'dsh', mode: 'run-code', schema: { name: 'run_code' } },
    ],
  });
  assert.equal(result.ptc.sdkTokens, estimateTextTokens(sdkText));
  assert.equal(result.ptc.sharedTokens + Object.values(result.ptc.tools).reduce((a, b) => a + b, 0), result.ptc.sdkTokens);
  assert.equal(result.nativeTools.runCodeTokens, result.toolRows[2].tokens);
  assert.equal(result.ptcToolAttribution.mcpTokens, result.ptc.tools.toolA);
  assert.equal(result.ptcToolAttribution.pluginTokens, result.ptc.tools.toolB);
  assert.equal(result.toolRows[0].tokens, result.ptc.tools.toolA);
  assert.equal(result.totals.agentCapabilityTokens, result.ptc.sdkTokens + result.nativeTools.runCodeTokens);
});

test('keeps provider-reported usage separate and buckets native tools by source', () => {
  const result = measureInitialRequest({
    request: initialRequest,
    tools: [
      { name: 'mcp_tool', source: 'mcp', mode: 'native', schema: { name: 'mcp_tool' } },
      { name: 'plug_tool', source: 'plugin', mode: 'native', schema: { name: 'plug_tool' } },
    ],
    providerUsage: { inputTokens: 900 },
  });
  assert.equal(result.nativeTools.mcpTokens, result.toolRows[0].tokens);
  assert.equal(result.nativeTools.pluginTokens, result.toolRows[1].tokens);
  assert.equal(result.totals.providerUsageInputTokens, 900);
  assert.notEqual(result.totals.providerUsageInputTokens, result.totals.estimatedTotalTokens);
});

test('rejects a later request so only the new-session initial request is measured', () => {
  assert.throws(() => measureInitialRequest({
    request: { header: { reason: 'change', startsSeries: false }, turn: 0, step: 1 },
  }), /initial request\/header/);
});
