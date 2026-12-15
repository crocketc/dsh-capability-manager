import test from 'node:test';
import assert from 'node:assert/strict';
import { groupForDefinition } from '../src/host.js';
import { staticToolNames } from '../src/tool-sources.js';

test('uses only the documented MCP naming rule without trusting tool-supplied provider labels', () => {
  assert.equal(groupForDefinition({ name: 'mcp__windows__read_file' }), 'mcp');
  assert.equal(groupForDefinition({ name: 'inspect', source: { kind: 'plugin', plugin: 'context-tools' } }), 'unknown');
  assert.equal(groupForDefinition({ name: 'inspect', source: { kind: 'dsh' } }), 'unknown');
  assert.equal(groupForDefinition({ name: 'run_code' }), 'unknown');
  assert.equal(groupForDefinition({ name: 'inspect' }), 'unknown');
});

test('the source scanner reads registry constructors and include pipelines as tool declarations', () => {
  const source = [
    'import { PtcToolRegistry } from \u0040deepseek-ai/dsh-tool-registry-ptc',
    '',
    'export function apply(ctx, config) {',
    '  ctx.tools.register({',
    "    name: 'plain_tool',",
    "    description: 'Declared directly.',",
    "    parameters: { type: 'object', properties: {}, additionalProperties: false },",
    '  })',
    '  const registry = new PtcToolRegistry(ctx, {',
    "    name: 'registry_tool',",
    "    description: 'Exposed through a PTC registry include.',",
    '    runtime: ctx.ptcRuntime,',
    '  })',
    '  ctx.tools.include(registry)',
    '  ctx.tools.include(new OtherRegistry(ctx, { name: ' + "'inline_registry_tool'" + ' }))',
    '  const builder = new Builder(ctx, { name: ' + "'not_a_tool'" + ' })',
    '  return () => ctx.tools.include(registry)',
    '}',
  ].join('\n')
  assert.deepEqual([...staticToolNames(source)].sort(),
    ['inline_registry_tool', 'plain_tool', 'registry_tool'])
})
