/**
 * Measure one assembled DSH request's initial injected context.
 *
 * This module consumes host-normalized request facts. It deliberately stores no
 * prompt text; callers may persist only the numeric result.
 */

const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;

const PROMPT_KINDS = new Set([
  'base-system',
  'automatic',
  'skill-catalog',
  'tool-prompt',
  'other',
]);
const TOOL_SOURCES = new Set(['mcp', 'dsh', 'plugin', 'unknown']);
const TOOL_MODES = new Set(['native', 'ptc', 'run-code']);

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  return value;
}

function nonEmpty(value, label) {
  text(value, label);
  if (value.length === 0) throw new TypeError(`${label} must not be empty`);
  return value;
}

/** DSH's fixed-density estimate for one plain-text prompt contribution. */
export function estimateTextTokens(value) {
  text(value, 'text');
  return Math.ceil(value.length / CHARS_PER_TOKEN);
}

function estimateSchemaTokens(schema) {
  return Math.ceil(JSON.stringify(schema).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

function validInitialRequest(request) {
  object(request, 'request');
  const header = object(request.header, 'request.header');
  if (header.reason !== 'initial' || header.startsSeries !== true) {
    throw new Error('measurement requires the initial request/header for a new session');
  }
  if (!Number.isInteger(request.turn) || request.turn < 0
    || !Number.isInteger(request.step) || request.step < 0) {
    throw new TypeError('request.turn and request.step must be non-negative integers');
  }
}

function addCategory(total, category, tokens) {
  total[category] += tokens;
}

function measurePtcSdk(ptcSdk) {
  if (ptcSdk === undefined) {
    return { sdkTokens: 0, sharedTokens: 0, tools: {}, sources: {} };
  }
  object(ptcSdk, 'ptcSdk');
  const sdkText = text(ptcSdk.text, 'ptcSdk.text');
  const declarations = ptcSdk.declarations ?? [];
  if (!Array.isArray(declarations)) throw new TypeError('ptcSdk.declarations must be an array');

  // Declarations are exact substrings from the rendered TOOLS_SDK section.
  // Locate each once, in order, so the SDK text's total is allocated without
  // counting the shared template or an item twice.
  const matches = [];
  let cursor = 0;
  for (const [index, declaration] of declarations.entries()) {
    object(declaration, `ptcSdk.declarations[${index}]`);
    const name = nonEmpty(declaration.name, `ptcSdk.declarations[${index}].name`);
    const fragment = nonEmpty(declaration.text, `ptcSdk.declarations[${index}].text`);
    const start = sdkText.indexOf(fragment, cursor);
    if (start < 0) throw new Error(`PTC declaration "${name}" is not present in ptcSdk.text in order`);
    const source = declaration.source ?? 'unknown';
    if (!TOOL_SOURCES.has(source)) throw new TypeError(`ptcSdk.declarations[${index}].source is unsupported`);
    matches.push({ name, source, start, end: start + fragment.length });
    cursor = start + fragment.length;
  }

  const sdkTokens = estimateTextTokens(sdkText);
  let previousCharacters = 0;
  let previousTokens = 0;
  let sharedTokens = 0;
  const toolTokens = new Map();
  const toolSources = new Map();
  const slices = [];
  cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) slices.push({ start: cursor, end: match.start });
    slices.push({ start: match.start, end: match.end, name: match.name, source: match.source });
    cursor = match.end;
  }
  if (cursor < sdkText.length) slices.push({ start: cursor, end: sdkText.length });
  for (const slice of slices) {
    previousCharacters += slice.end - slice.start;
    const nextTokens = Math.ceil(previousCharacters / CHARS_PER_TOKEN);
    const tokens = nextTokens - previousTokens;
    previousTokens = nextTokens;
    if (slice.name === undefined) sharedTokens += tokens;
    else {
      toolTokens.set(slice.name, (toolTokens.get(slice.name) ?? 0) + tokens);
      toolSources.set(slice.name, slice.source);
    }
  }
  return {
    sdkTokens,
    sharedTokens,
    tools: Object.fromEntries(toolTokens),
    sources: Object.fromEntries(toolSources),
  };
}

/**
 * Measure a newly assembled session's first DSH model request.
 *
 * Input contract:
 * - `request.header` is the durable DSH request/header event data; only
 *   `{reason: 'initial', startsSeries: true}` is accepted.
 * - `promptParts` are the final system-prompt contributions, each tagged with
 *   provenance. Skill catalog entries may carry `workspace: true`.
 * - `tools` are the actual model-visible schemas. PTC's `TOOLS_SDK` text is
 *   supplied once as `ptcSdk`, with exact per-tool declaration substrings for
 *   additive attribution. The `run_code` entry is a separate tool row.
 * - `providerUsage` is the completed assistant message's normalized usage and
 *   is returned separately as a reference, never added to estimates.
 *
 * The host should call this after the initial assistant/message is committed,
 * using facts captured from the request/header and the request passed to the
 * LLM seam. Do not use later step requests or an existing/resumed session.
 */
export function measureInitialRequest(input) {
  object(input, 'input');
  validInitialRequest(input.request);
  const promptParts = input.promptParts ?? [];
  const tools = input.tools ?? [];
  if (!Array.isArray(promptParts)) throw new TypeError('promptParts must be an array');
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');

  const prompt = {
    baseSystemTokens: 0,
    automaticTokens: 0,
    skillCatalogTokens: 0,
    workspaceSkillCatalogTokens: 0,
    toolPromptTokens: 0,
    otherTokens: 0,
  };
  for (const [index, part] of promptParts.entries()) {
    object(part, `promptParts[${index}]`);
    if (!PROMPT_KINDS.has(part.kind)) throw new TypeError(`promptParts[${index}].kind is unsupported`);
    const tokens = estimateTextTokens(text(part.text, `promptParts[${index}].text`));
    switch (part.kind) {
      case 'base-system': addCategory(prompt, 'baseSystemTokens', tokens); break;
      case 'automatic': addCategory(prompt, 'automaticTokens', tokens); break;
      case 'skill-catalog':
        addCategory(prompt, 'skillCatalogTokens', tokens);
        if (part.workspace === true) addCategory(prompt, 'workspaceSkillCatalogTokens', tokens);
        break;
      case 'tool-prompt': addCategory(prompt, 'toolPromptTokens', tokens); break;
      case 'other': addCategory(prompt, 'otherTokens', tokens); break;
    }
  }

  const nativeTools = { mcpTokens: 0, dshTokens: 0, pluginTokens: 0, unknownTokens: 0, runCodeTokens: 0 };
  const toolRows = [];
  const names = new Set();
  for (const [index, tool] of tools.entries()) {
    object(tool, `tools[${index}]`);
    const name = nonEmpty(tool.name, `tools[${index}].name`);
    if (names.has(name)) throw new Error(`duplicate model-visible tool "${name}"`);
    names.add(name);
    if (!TOOL_SOURCES.has(tool.source)) throw new TypeError(`tools[${index}].source is unsupported`);
    if (!TOOL_MODES.has(tool.mode)) throw new TypeError(`tools[${index}].mode is unsupported`);
    let tokens = 0;
    if (tool.mode !== 'ptc') tokens = estimateSchemaTokens(object(tool.schema, `tools[${index}].schema`));
    const row = { name, source: tool.source, mode: tool.mode, tokens, enabled: tool.enabled !== false };
    toolRows.push(row);
    if (tool.mode === 'run-code') nativeTools.runCodeTokens += tokens;
    else if (tool.mode === 'native') nativeTools[`${tool.source}Tokens`] += tokens;
  }

  const ptc = measurePtcSdk(input.ptcSdk);
  const ptcToolAttribution = { mcpTokens: 0, dshTokens: 0, pluginTokens: 0, unknownTokens: 0 };
  for (const row of toolRows) {
    if (row.mode !== 'ptc') continue;
    if (ptc.tools[row.name] === undefined) throw new Error(`PTC tool "${row.name}" has no rendered SDK declaration`);
    if (ptc.sources[row.name] !== row.source) throw new Error(`PTC tool "${row.name}" source disagrees with its rendered declaration`);
    row.tokens = ptc.tools[row.name];
    ptcToolAttribution[`${row.source}Tokens`] += row.tokens;
  }
  const skillCatalogTokens = prompt.skillCatalogTokens;
  const agentCapabilityTokens = skillCatalogTokens + prompt.toolPromptTokens
    + nativeTools.mcpTokens + nativeTools.dshTokens + nativeTools.pluginTokens
    + nativeTools.unknownTokens + nativeTools.runCodeTokens + ptc.sdkTokens;
  const automaticInjectionTokens = prompt.automaticTokens + prompt.otherTokens;
  const estimatedTotalTokens = prompt.baseSystemTokens + automaticInjectionTokens + agentCapabilityTokens;

  let providerUsageInputTokens;
  if (input.providerUsage !== undefined) {
    object(input.providerUsage, 'providerUsage');
    const count = input.providerUsage.inputTokens;
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError('providerUsage.inputTokens must be a non-negative safe integer');
    }
    providerUsageInputTokens = count;
  }

  return {
    prompt,
    nativeTools,
    ptcToolAttribution,
    toolRows,
    ptc: { sdkTokens: ptc.sdkTokens, sharedTokens: ptc.sharedTokens, tools: ptc.tools },
    totals: {
      skillCatalogTokens,
      agentCapabilityTokens,
      automaticInjectionTokens,
      estimatedTotalTokens,
      ...(providerUsageInputTokens === undefined ? {} : { providerUsageInputTokens }),
    },
  };
}
