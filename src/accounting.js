import { estimateTextTokens, measureInitialRequest } from './measurement.js';

const EMPTY_GROUPS = ['mcp', 'dsh', 'plugin', 'unknown'];
const AUTOMATIC_SOURCES = new Set(['runtime-context', 'time-context', 'tmux-context']);

function asSet(value) {
  return value instanceof Set ? value : new Set(value ?? []);
}

function mapGet(map, key) {
  if (map instanceof Map) return map.get(key);
  if (map && typeof map === 'object') return map[key];
  return undefined;
}

function groupFor(name, groupByName) {
  const value = mapGet(groupByName, name);
  if (value === 'builtin' || value === 'dsh') return 'dsh';
  if (value === 'mcp' || value === 'plugin' || value === 'unknown') return value;
  return 'unknown';
}

/** Count unique capabilities from the model-visible request rows. */
export function countRequestCapabilities(toolRows, skillCount = 0) {
  const categoryCounts = { tool: 0, mcp: 0, skill: skillCount, runCode: 0 };
  const seen = new Set();
  for (const row of toolRows ?? []) {
    if (!row?.name || seen.has(row.name)) continue;
    seen.add(row.name);
    if (row.mode === 'run-code' || row.name === 'run_code') categoryCounts.runCode++;
    else if (row.source === 'mcp') categoryCounts.mcp++;
    else categoryCounts.tool++;
  }
  return {
    count: categoryCounts.tool + categoryCounts.mcp + categoryCounts.skill + categoryCounts.runCode,
    categoryCounts,
  };
}

function topLevelFields(body, offset, groupByName) {
  const fields = [];
  const pattern = /^  (?:"((?:[^"\\]|\\.)*)"|([A-Za-z_$][\w$]*)):\s/gm;
  for (const match of body.matchAll(pattern)) {
    let name;
    try { name = match[1] === undefined ? match[2] : JSON.parse(`"${match[1]}"`); }
    catch { continue; }
    const propertyStart = match.index;
    const lineStart = body.lastIndexOf('\n', propertyStart - 1) + 1;
    let start = lineStart;
    const previousLineEnd = Math.max(0, lineStart - 1);
    const previousLineStart = body.lastIndexOf('\n', previousLineEnd - 1) + 1;
    const previousLine = body.slice(previousLineStart, previousLineEnd).trim();
    if (previousLine.startsWith('/**') && previousLine.endsWith('*/')) start = previousLineStart;
    fields.push({ name, start: offset + start });
  }
  return fields;
}

function pythonSdkDeclarations(text, groupByName) {
  const fence = /\x60{3}python\r?\n([\s\S]*?)\r?\n\x60{3}/i.exec(text);
  if (!fence) return undefined;
  const code = fence[1];
  const codeOffset = fence.index + fence[0].indexOf(code);
  const topLevel = [...code.matchAll(/^(class ([^\s(]+)\(([^)]*)\):|tools: Tools)\s*$/gm)];
  const classBlocks = new Map();
  for (let index = 0; index < topLevel.length; index += 1) {
    const match = topLevel[index];
    if (!match[2] || !match[3].split(',').some(base => base.trim() === 'TypedDict')) continue;
    const end = topLevel[index + 1]?.index ?? code.length;
    classBlocks.set(match[2], {
      text: code.slice(match.index, end),
      start: codeOffset + match.index,
    });
  }

  const toolsClass = /^class Tools\(Protocol\):\s*$/m.exec(code);
  const valueMatch = /^tools: Tools\s*$/gm.exec(code);
  if (!toolsClass || !valueMatch || valueMatch.index <= toolsClass.index) return [];
  const bodyStart = toolsClass.index + toolsClass[0].length;
  const memberText = code.slice(bodyStart, valueMatch.index);
  const memberPattern = /^ {4}(?:async def [^\s(]+\(|# tools\[("(?:\\.|[^"\\])*")\]\()/gm;
  const starts = [...memberText.matchAll(memberPattern)];
  const members = starts.map((match, index) => {
    const methodName = /^ {4}async def ([^\s(]+)\(/.exec(match[0]);
    const quotedName = /^ {4}# tools\[("(?:\\.|[^"\\])*")\]\(/.exec(match[0]);
    let name = methodName?.[1];
    if (!name && quotedName) {
      try { name = JSON.parse(quotedName[1]); } catch { return undefined; }
    }
    if (typeof name !== 'string' || name.length === 0) return undefined;
    const end = starts[index + 1]?.index ?? memberText.length;
    const fragment = memberText.slice(match.index, end);
    const identifiers = new Set(fragment.match(/[A-Za-z_]\w*/g) ?? []);
    return {
      name,
      source: groupFor(name, groupByName),
      text: fragment,
      start: codeOffset + bodyStart + match.index,
      typeNames: [...classBlocks.keys()].filter(typeName => identifiers.has(typeName)),
    };
  }).filter(Boolean);

  const ownersByType = new Map([...classBlocks.keys()].map(name => [name, new Set()]));
  for (const member of members) {
    const pending = [...member.typeNames];
    const visited = new Set();
    while (pending.length > 0) {
      const typeName = pending.pop();
      if (visited.has(typeName)) continue;
      visited.add(typeName);
      ownersByType.get(typeName)?.add(member.name);
      const block = classBlocks.get(typeName);
      if (!block) continue;
      const identifiers = new Set(block.text.match(/[A-Za-z_]\w*/g) ?? []);
      for (const nested of classBlocks.keys()) {
        if (!visited.has(nested) && identifiers.has(nested)) pending.push(nested);
      }
    }
  }

  const declarations = members.map(({ name, source, text: fragment, start }) => ({ name, source, text: fragment, start }));
  for (const [typeName, block] of classBlocks) {
    const owners = ownersByType.get(typeName);
    if (owners?.size === 1) {
      const name = owners.values().next().value;
      declarations.push({ name, source: groupFor(name, groupByName), text: block.text, start: block.start });
    }
  }
  declarations.sort((a, b) => a.start - b.start);
  return declarations.map(({ name, source, text: fragment }) => ({ name, source, text: fragment }));
}

/** Extract actual per-tool property fragments from DSH's rendered SDK text. */
export function sdkDeclarations(text, groupByName = new Map()) {
  if (typeof text !== 'string') throw new TypeError('SDK text must be a string');
  const pythonDeclarations = pythonSdkDeclarations(text, groupByName);
  if (pythonDeclarations !== undefined) return pythonDeclarations;
  const markers = [
    ['interface ToolArgsMap {', '\n\ninterface ToolOutputMap {'],
    ['interface ToolOutputMap {', '\n\ntype ToolName ='],
  ];
  const spans = [];
  for (const [open, close] of markers) {
    const openAt = text.indexOf(open);
    if (openAt < 0) continue;
    const bodyStart = openAt + open.length;
    const closeAt = text.indexOf(close, bodyStart);
    if (closeAt < 0) continue;
    const body = text.slice(bodyStart, closeAt);
    const innerEnd = body.lastIndexOf('\n}');
    spans.push({ start: bodyStart, end: bodyStart + (innerEnd < 0 ? body.length : innerEnd), body });
  }
  const entries = [];
  for (const span of spans) {
    const fields = topLevelFields(span.body, span.start, groupByName);
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      const end = fields[index + 1]?.start ?? span.end;
      entries.push({
        name: field.name,
        source: groupFor(field.name, groupByName),
        text: text.slice(field.start, end),
        start: field.start,
      });
    }
  }
  entries.sort((a, b) => a.start - b.start);
  return entries.map(({ name, source, text: fragment }) => ({ name, source, text: fragment }));
}

function seqOf(event, index) {
  return Number.isSafeInteger(event?.seq) ? event.seq : index;
}

function applySurfaceEvent(surface, event) {
  if (event.surfaceOp === 'append') {
    surface.push(event);
    return;
  }
  const op = event.surfaceOp;
  if (op?.op !== 'replace') return;
  const first = surface.findIndex(item => item.seq === op.startSeq);
  const last = surface.findIndex(item => item.seq === op.endSeq);
  if (first < 0 || last < first) {
    // A replacement may target a source omitted from a partial event stream.
    // Keep the latest event visible rather than silently losing its prompt.
    surface.push(event);
    return;
  }
  surface.splice(first, last - first + 1, event);
}

function textOfBlock(block) {
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

function workspaceMarked(source, context) {
  if (source?.workspace === true || source?.scope === 'workspace' || source?.origin === 'workspace') return true;
  return context.workspaceId !== undefined && source?.workspaceId === context.workspaceId;
}

function sourceWorkspaceTokenCount(message, context) {
  const names = asSet(context.workspaceSkillNames);
  if (names.size === 0) return undefined;
  const content = (message.content ?? []).map(textOfBlock).join('\n');
  const catalogEntries = message.source?.entries;
  if (!Array.isArray(catalogEntries)) return undefined;
  const workspaceLines = [];
  for (const entry of catalogEntries) {
    if (typeof entry?.name !== 'string' || !names.has(entry.name)) continue;
    const line = content.split('\n').find(candidate => candidate.includes(`\`${entry.name}\`:`));
    if (line !== undefined) workspaceLines.push(line);
  }
  return workspaceLines.length === 0 ? 0 : estimateTextTokens(workspaceLines.join('\n'));
}

function promptKind(name, context) {
  const explicit = mapGet(context.promptKindByName, name);
  if (['base-system', 'automatic', 'skill-catalog', 'tool-prompt', 'ptc-sdk', 'other'].includes(explicit)) return explicit;
  if (asSet(context.baseSectionNames).has(name)) return 'base-system';
  if (asSet(context.skillCatalogSectionNames).has(name)) return 'skill-catalog';
  if (name === (context.ptcSectionName ?? 'tools:sdk')) return 'ptc-sdk';
  if (name.startsWith('tools:') || name.startsWith('tool:')) return 'tool-prompt';
  return 'automatic';
}

function addSystemMessage(message, promptParts, ptcSections, context) {
  const content = Array.isArray(message.content) ? message.content : [];
  const sections = message.source?.sections;
  if (!Array.isArray(sections) || sections.length === 0) {
    const text = content.map(textOfBlock).filter(Boolean).join('\n\n');
    if (text && context.firstSystemSections?.map(section => section.text).join('\n\n') === text) {
      for (const section of context.firstSystemSections) {
        const kind = promptKind(section.name, context);
        if (kind === 'ptc-sdk') ptcSections.push(section.text);
        else promptParts.push({ kind, text: section.text });
      }
      return;
    }
    if (text) promptParts.push({ kind: 'other', text });
    return;
  }

  const attributed = new Set();
  const addIndex = (index, kind) => {
    if (!Number.isInteger(index) || index < 0 || index >= content.length || attributed.has(index)) return;
    attributed.add(index);
    const text = textOfBlock(content[index]);
    if (!text) return;
    if (kind === 'ptc-sdk') ptcSections.push(text);
    else promptParts.push({ kind, text });
  };

  for (const section of sections) {
    const kind = promptKind(section.name, context);
    if (section.state === 'active') addIndex(section.contentIndex, kind);
    for (const index of section.noticeIndex ?? []) addIndex(index, kind);
  }
  for (let index = 0; index < content.length; index += 1) addIndex(index, 'other');
}

function addRuntimeMessage(message, promptParts, workspaceSkillTokens, context) {
  const source = message.source ?? {};
  const text = (message.content ?? []).map(textOfBlock).filter(Boolean).join('\n\n');
  if (!text) return workspaceSkillTokens;
  if (source.kind === 'skill-catalog') {
    const workspace = workspaceMarked(source, context);
    promptParts.push({ kind: 'skill-catalog', text, ...(workspace ? { workspace: true } : {}) });
    if (!workspace) {
      const perSkillTokens = sourceWorkspaceTokenCount(message, context);
      if (perSkillTokens !== undefined) workspaceSkillTokens += perSkillTokens;
    }
    return workspaceSkillTokens;
  }
  if (AUTOMATIC_SOURCES.has(source.kind)) {
    const sections = source.sections;
    const included = sections?.filter(section => !excludedRuntimeSection(section.name));
    if (!included || included.length === sections.length) promptParts.push({ kind: 'automatic', text });
    else if (included.length) {
      const persistedBody = sections.map(section => section.text).join('\n\n');
      const body = included.map(section => section.text).join('\n\n');
      promptParts.push({ kind: 'automatic', text: text.includes(persistedBody) ? text.replace(persistedBody, body) : body });
    }
    return workspaceSkillTokens;
  }
  // User text, workspace instructions, chat history, and arbitrary plugin
  // messages are deliberately outside the P0 initial-injection budget.
  return workspaceSkillTokens;
}

export function excludedRuntimeSection(name = '') {
  return /working.directory|project.instruction|workspace.instruction|agent.instruction/i.test(name);
}

/**
 * Read a settled first request from DSH's durable SessionEvent shape.
 *
 * `recordEvents` is `session.snapshotEvents()` (or an equivalent ordered array
 * of `{type, seq, data, surfaceOp, sourceEventSeqs}` records). `context` may
 * supply `presetId`, `workspaceId`, `groupByName`, `baseSectionNames`,
 * `promptKindByName`, `skillCatalogSectionNames`, `workspaceSkillNames`,
 * `ptcSectionName`, and exact `ptcDeclarations` extracted by the live PTC
 * assembler. Returns `undefined` until both the initial header and its matching
 * assistant/message have been committed.
 */
export function readInitial(recordEvents, context = {}) {
  if (!Array.isArray(recordEvents)) throw new TypeError('recordEvents must be an array of SessionEvent records');
  const events = recordEvents.map((event, index) => ({ event, index, seq: seqOf(event, index) }))
    .sort((a, b) => a.seq - b.seq);
  const headerEntry = events.find(({ event }) => event?.type === 'request/header' && event.data?.reason === 'initial');
  if (!headerEntry) return undefined;

  const stepEntry = [...events].reverse().find(({ event, seq }) => seq < headerEntry.seq && event?.type === 'step/start');
  if (!stepEntry) return undefined;
  const { turn, step } = stepEntry.event.data ?? {};
  if (!Number.isInteger(turn) || !Number.isInteger(step)) return undefined;
  const assistantEntry = events.find(({ event, seq }) => seq > headerEntry.seq
    && event?.type === 'assistant/message'
    && event.data?.turn === turn && event.data?.step === step);
  if (!assistantEntry) return undefined;

  const surface = [];
  for (const { event, seq } of events) {
    if (seq >= headerEntry.seq) break;
    if (['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(event?.type)) {
      applySurfaceEvent(surface, event);
    }
  }

  const promptParts = [];
  const ptcSections = [];
  let workspaceSkillCatalogTokens = 0;
  for (const event of surface) {
    if (event.type === 'system/message') {
      addSystemMessage(event.data?.message ?? {}, promptParts, ptcSections, context);
    } else if (event.type === 'user/message') {
      workspaceSkillCatalogTokens = addRuntimeMessage(event.data ?? {}, promptParts, workspaceSkillCatalogTokens, context);
    }
  }

  const header = headerEntry.event.data.header ?? {};
  const schemas = Array.isArray(header.tools) ? header.tools : [];
  const tools = schemas.map(schema => {
    const name = schema.name;
    const mode = name === 'run_code' ? 'run-code' : (mapGet(context.toolModeByName, name) ?? 'native');
    return { name, source: groupFor(name, context.groupByName), mode, schema };
  });
  const ptcDeclarations = context.ptcDeclarations
    ?? sdkDeclarations(ptcSections.join('\n\n'), context.groupByName);
  const ptcNames = new Map();
  for (const declaration of ptcDeclarations) ptcNames.set(declaration.name, declaration.source);
  for (const [name, source] of ptcNames) tools.push({ name, source, mode: 'ptc' });

  const usage = assistantEntry.event.data?.usage;
  const providerUsage = Number.isSafeInteger(usage?.inputTokens) && usage.inputTokens >= 0
    ? { inputTokens: usage.inputTokens }
    : undefined;
  const route = header.config ?? {};
  const requestPtcText = ptcSections.join('\n\n');
  const skillEntries = surface.flatMap(event =>
    event.type === 'user/message' && event.data?.source?.kind === 'skill-catalog'
      ? event.data.source.entries ?? [] : []);
  const skillNames = skillEntries.map(entry => entry?.name).filter(name => typeof name === 'string');
  const measured = measureInitialRequest({
    request: { header: { reason: 'initial', startsSeries: true }, turn, step },
    promptParts,
    tools,
    ...(ptcSections.length === 0 ? {} : {
      ptcSdk: {
        text: requestPtcText,
        declarations: ptcDeclarations,
      },
    }),
    ...(providerUsage === undefined ? {} : { providerUsage }),
  });
  measured.prompt.workspaceSkillCatalogTokens += workspaceSkillCatalogTokens;
  const { count, categoryCounts } = countRequestCapabilities(measured.toolRows, skillEntries.length);

  return {
    ...(context.presetId === undefined ? {} : { presetId: context.presetId }),
    ...(context.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
    request: {
      seq: headerEntry.seq,
      turn,
      step,
      ...(typeof route.provider === 'string' ? { provider: route.provider } : {}),
      ...(typeof route.model === 'string' ? { model: route.model } : {}),
    },
    measured,
    count,
    categoryCounts,
    skillNames,
    ...(workspaceSkillCatalogTokens > 0 ? { workspaceSkillCatalogTokens } : {}),
  };
}

/** Format the additive budget rows for the UI, omitting zero rows. */
export function formatBudget(measuredInput, count) {
  const measured = measuredInput?.measured ?? measuredInput;
  if (!measured?.prompt || !measured?.nativeTools || !measured?.totals) {
    throw new TypeError('measured must be a measurement result or readInitial result');
  }
  const prompt = measured.prompt;
  const native = measured.nativeTools;
  const ptcAttribution = measured.ptcToolAttribution ?? { mcpTokens: 0, dshTokens: 0, pluginTokens: 0, unknownTokens: 0 };
  const automaticTokens = prompt.automaticTokens + prompt.otherTokens;
  const capability = measured.totals.agentCapabilityTokens;
  const total = measured.totals.estimatedTotalTokens;
  const workspaceSkills = Math.min(prompt.skillCatalogTokens, prompt.workspaceSkillCatalogTokens ?? 0);
  const sharedSkills = prompt.skillCatalogTokens - workspaceSkills;
  const rows = [
    ['base-system', '基础系统提示词', prompt.baseSystemTokens],
    ['automatic', '其他自动注入', automaticTokens],
    ['skill-catalog', '全局技能目录', sharedSkills],
    ['workspace-skill-catalog', '工作区技能目录', workspaceSkills],
    ['tool-prompt', '工具提示', prompt.toolPromptTokens],
    ['mcp-tools', 'MCP工具定义', native.mcpTokens],
    ['builtin-tools', '内置工具定义', native.dshTokens],
    ['plugin-tools', '其他插件工具定义', native.pluginTokens],
    ['unknown-tools', '其他来源工具定义', native.unknownTokens],
    ['ptc-shared', 'PTC共享声明与模板', measured.ptc?.sharedTokens ?? 0],
    ['ptc-mcp-tools', 'PTC MCP工具声明', ptcAttribution.mcpTokens],
    ['ptc-builtin-tools', 'PTC 内置工具声明', ptcAttribution.dshTokens],
    ['ptc-plugin-tools', 'PTC其他插件工具声明', ptcAttribution.pluginTokens],
    ['ptc-unknown-tools', 'PTC其他来源工具声明', ptcAttribution.unknownTokens],
    ['run-code', 'run_code入口', native.runCodeTokens],
  ];
  return {
    count,
    categoryCounts: measuredInput?.categoryCounts ?? { tool: 0, mcp: 0, skill: 0, runCode: 0 },
    capability,
    total,
    breakdown: rows.filter(([, , tokens]) => tokens > 0).map(([key, label, tokens]) => ({ key, label, tokens })),
  };
}
