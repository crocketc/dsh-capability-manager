# Ticket 03: PTC request-budget parity

- **Branch:** `codex/0.4.2-03-ptc-budget`
- **Status:** implementation and isolated verification complete; real-host Web/Desktop PTC acceptance remains pending.
- **Ticket:** `.scratch/0.4.2/issues/03-ptc-request-budget-parity.md`

## Implementation

- `src/accounting.js` now parses both DSH PTC SDK renderings. It extracts TypeScript tool names and exact fragments from `ToolArgsMap` / `ToolOutputMap`, and parses Python `Tools(Protocol)` methods, exotic-name comment declarations, and uniquely owned referenced `TypedDict` blocks from the rendered SDK text. Shared Python type blocks stay in the shared SDK remainder instead of being attributed to multiple tools. Source attribution still comes from the existing conservative name/source map.
- The PTC fixture compares the live Agent budget's SDK names with names independently extracted from that same Agent request's rendered TypeScript SDK content. It separately asserts the request header exposes only one `run_code`, preserves the settled provider input usage separately, and checks SDK plus `run_code` accounting.
- A pinned-renderer Python fixture covers nested argument/output `TypedDict`s, an MCP tool, an exotic name, exact source attribution, and additive token partitioning. It confirms the SDK text total is counted once and `run_code` is added separately.
- PTC tool-manager tests cover `tool_list` in ordinary on-demand mode and `tool_find` in MCP on-demand mode. Each appears only when its target preset condition is met, retains `dsh-tool-manager` package evidence, and is attributed to the plugin token bucket.
- The fixture's outer `try/finally` now includes workspace creation and fixture setup, so early assertions and runtime failures remove both temporary directories.

## DSH source verification

The isolated integration install pins `@deepseek-ai/dsh-agent-loop`, `@deepseek-ai/dsh-tools`, and `@deepseek-ai/dsh-tool-executor-ptc` at `0.2.2-rc.5`, with Cordis `4.1.0`.

- `integration/dsh-rc5-presets/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:298-300` resolves a `toolSet` and passes that same set to `systemPrompt.assemble()`.
- `.../@deepseek-ai/dsh-tools/src/index.ts:305-306,339` derives prompt-section definitions from that resolved set and renders the executor section text from those definitions.
- `.../@deepseek-ai/dsh-tool-executor-ptc/src/index.ts:18-20,37,47-48` selects the TypeScript or Python SDK renderer, contributes the `tools:sdk` section, and supplies only the fixed PTC transport schema through `describe()`.
- `.../@deepseek-ai/dsh-tool-executor-ptc/src/py-types.ts:762-815` emits Python `TypedDict` blocks, `Tools(Protocol)` method/comment declarations, and the `tools: Tools` singleton. `.../src/ts-types.ts:313-329` emits the TypeScript SDK maps.

These are dependency source files used as evidence only; no DSH source was modified.

## Test-first record and verification

The first integration assertion used the pinned DSH Python renderer and failed before the parser change: the current parser returned `[]` while the expected declarations were `lookup` and `mcp__fixture_docs__search`. After adding Python parsing, that assertion passed. The subsequent fixture also verifies `odd-name` and token/source partitioning.

- `npm test`: **64 passed, 0 failed**.
- `npm run --prefix integration/dsh-rc5-presets verify`: **passed** for five rc.5 preset Agents and 11 captured Agent requests, using a local mock LLM adapter and fixture MCP server; no paid model request was made. The PTC budget names matched the SDK names in the same captured request.
- `npm run --prefix integration/dsh-rc5 verify`: **passed**. This separate source fixture explicitly does not cover shipped preset composition.
- `git diff --check`: clean after final edits.
- Failure cleanup was exercised by running the preset fixture with an invalid `DCM_WINDOWS_MCP_MODE`, causing an expected early assertion failure (exit 1). The fixture and workspace temp-directory prefixes were both empty after exit. A normal fixture run also completed successfully.

## Acceptance still pending

This branch does not claim real Web or Desktop profile captures. Ticket 02's Web 15 / Desktop 16 native profile capture remains pending, and no same-condition Web and Desktop PTC requests were available in this isolated worktree. The isolated rc.5 fixture verifies the request/accounting seam with a mock adapter and shipped preset composition, but it is not a substitute for those host captures. Keep ticket 03 `in-progress` until both hosts are compared against their own PTC SDK request text and fixed `run_code` entry.

The TypeScript parser is exercised by the real rc.5 TypeScript Agent fixture. Python is exercised directly with DSH rc.5's exported `renderToolsSdkPy()` and the production parser; an end-to-end host configured to use Python was not captured.
