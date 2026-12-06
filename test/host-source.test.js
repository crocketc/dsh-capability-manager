import test from 'node:test';
import assert from 'node:assert/strict';
import { groupForDefinition } from '../src/host.js';

test('uses only the documented MCP naming rule without trusting tool-supplied provider labels', () => {
  assert.equal(groupForDefinition({ name: 'mcp__windows__read_file' }), 'mcp');
  assert.equal(groupForDefinition({ name: 'inspect', source: { kind: 'plugin', plugin: 'context-tools' } }), 'unknown');
  assert.equal(groupForDefinition({ name: 'inspect', source: { kind: 'dsh' } }), 'unknown');
  assert.equal(groupForDefinition({ name: 'run_code' }), 'unknown');
  assert.equal(groupForDefinition({ name: 'inspect' }), 'unknown');
});
