import test from 'node:test';
import assert from 'node:assert/strict';
import { groupForDefinition } from '../src/host.js';

test('classifies MCP services and explicit plugin metadata while retaining the other-source fallback', () => {
  assert.equal(groupForDefinition({ name: 'mcp__windows__read_file' }), 'mcp');
  assert.equal(groupForDefinition({ name: 'inspect', source: { kind: 'plugin', plugin: 'context-tools' } }), 'plugin');
  assert.equal(groupForDefinition({ name: 'inspect', plugin: 'context-tools' }), 'plugin');
  assert.equal(groupForDefinition({ name: 'inspect' }), 'unknown');
});
