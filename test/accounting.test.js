import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBudget, readInitial, sdkDeclarations } from '../src/accounting.js';
import { estimateTextTokens } from '../src/measurement.js';

test('extracts exact declaration fragments from both rendered SDK maps', () => {
  const sdk = [
    'interface ToolArgsMap {',
    '  /** Lookup one value. */',
    '  lookup: {',
    '    query: string;',
    '  };',
    '}',
    '',
    'interface ToolOutputMap {',
    '  lookup: { value: string };',
    '}',
    '',
    'type ToolName = keyof ToolOutputMap',
  ].join('\n');
  const declarations = sdkDeclarations(sdk, new Map([['lookup', 'mcp']]));
  assert.equal(declarations.length, 2);
  assert.deepEqual(declarations.map(item => item.name), ['lookup', 'lookup']);
  assert.deepEqual(declarations.map(item => item.source), ['mcp', 'mcp']);
  assert.ok(declarations.every(item => sdk.includes(item.text)));
});

function sessionEvents({ settled = true } = {}) {
  return [
    { type: 'step/start', seq: 0, data: { turn: 0, step: 0 } },
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: {
      source: { kind: 'user' }, content: [{ type: 'text', text: 'exclude this question' }],
    } },
    { type: 'user/message', seq: 2, surfaceOp: 'append', data: {
      source: {
        kind: 'skill-catalog', form: 'catalog',
        entries: [{ name: 'workspace-skill', description: 'A workspace helper.' }],
      },
      content: [{ type: 'text', text: '<system-reminder>\n- `workspace-skill`: A workspace helper.\n</system-reminder>' }],
    } },
    { type: 'system/message', seq: 3, surfaceOp: 'append', data: {
      turn: 0, step: 0,
      message: {
        content: [
          { type: 'text', text: 'Core rules' },
          { type: 'text', text: 'tool instructions' },
          { type: 'text', text: 'shared template\nlookup: string;\n' },
        ],
        source: { kind: 'system-prompt', sections: [
          { name: 'core', order: 0, state: 'active', contentIndex: 0 },
          { name: 'tools:lookup', order: 1, state: 'active', contentIndex: 1 },
          { name: 'tools:sdk', order: 2, state: 'active', contentIndex: 2 },
        ] },
      },
    } },
    { type: 'request/header', seq: 4, data: {
      reason: 'initial', header: {
        config: { provider: 'test-provider', model: 'test-model' },
        tools: [{ name: 'run_code', description: 'Execute code', parameters: { type: 'object' } }],
      },
    } },
    ...(settled ? [{ type: 'assistant/message', seq: 5, surfaceOp: 'append', data: {
      turn: 0, step: 0, message: { content: [], source: { kind: 'model', provider: 'test-provider', model: 'test-model' } },
      usage: { inputTokens: 777, outputTokens: 8 },
    } }] : []),
  ];
}

test('reads only a settled initial header, tags provenance, and formats additive UI rows', () => {
  const result = readInitial(sessionEvents(), {
    presetId: 'standard',
    workspaceId: '/workspace',
    workspaceSkillNames: new Set(['workspace-skill']),
    baseSectionNames: new Set(['core']),
    groupByName: new Map([['run_code', 'builtin']]),
  });
  assert.equal(result.presetId, 'standard');
  assert.equal(result.workspaceId, '/workspace');
  assert.equal(result.request.provider, 'test-provider');
  assert.equal(result.request.model, 'test-model');
  assert.equal(result.measured.prompt.baseSystemTokens, 3);
  assert.ok(result.measured.prompt.toolPromptTokens > 0);
  assert.ok(result.workspaceSkillCatalogTokens > 0);
  assert.equal(result.measured.totals.providerUsageInputTokens, 777);
  const budget = formatBudget(result, 3);
  assert.equal(budget.count, 3);
  assert.equal(budget.capability, result.measured.totals.agentCapabilityTokens);
  assert.equal(budget.total, result.measured.totals.estimatedTotalTokens);
  assert.deepEqual(budget.categoryCounts, { tool: 1, mcp: 0, skill: 1 });
  assert.ok(budget.breakdown.some(item => item.key === 'run-code'));
  assert.ok(budget.breakdown.some(item => item.key === 'ptc-shared'));
  assert.equal(budget.breakdown.reduce((sum, row) => sum + row.tokens, 0), budget.total);
});

test('returns no record until the initial request has a matching assistant settlement', () => {
  assert.equal(readInitial(sessionEvents({ settled: false }), {}), undefined);
  const resumeOnly = [{ type: 'request/header', seq: 0, data: { reason: 'resume', header: {} } }];
  assert.equal(readInitial(resumeOnly, {}), undefined);
});

test('counts isolated time and tmux snapshots while excluding workspace instructions', () => {
  const events = sessionEvents();
  const baseline = formatBudget(readInitial(events)).breakdown.find(row => row.key === 'automatic')?.tokens ?? 0;
  for (const event of events) if (event.seq >= 4) event.seq += 3;
  const automatic = [
    ['time-context', 'The current local date is November 29.'],
    ['tmux-context', 'This session is running in a tmux pane.'],
  ];
  const injected = [...automatic, ['workspace-instructions', 'These instructions are outside the budget.']];
  events.push(...injected.map(([kind, text], index) => ({
    type: 'user/message', seq: 4 + index, surfaceOp: 'append',
    data: { source: { kind, form: 'snapshot', sections: [{ name: kind, text }] }, content: [{ type: 'text', text }] },
  })));
  const breakdown = formatBudget(readInitial(events)).breakdown;
  assert.equal(breakdown.find(row => row.key === 'automatic')?.tokens,
    baseline + automatic.reduce((total, [, text]) => total + estimateTextTokens(text), 0));
});
