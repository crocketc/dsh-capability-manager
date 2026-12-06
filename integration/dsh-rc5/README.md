# DSH 0.2.2-rc.5 request/execute fixture

This opt-in fixture loads the published DSH `0.2.2-rc.5` tools, system prompt, PTC executor, and MCP client packages. It launches a local MCP stdio server with two individual schemas, then exercises the production `resolve()` result, prompt assembly, native `ToolExecutionPipeline`, PTC SDK/bindings, MCP ON/OFF execution, DSH `tools/change` notifications, and MCP list-change registration/removal. It checks that host-admitted gated and deferred MCP definitions survive stale saved switches. It does not run as part of the root `npm test` suite.

Run from the repository root:

```powershell
npm ci --prefix integration/dsh-rc5
npm run --prefix integration/dsh-rc5 verify
```

The five scopes (`standard`, `ptc`, `minimal`, `cordis`, and `custom`) are synthetic fixtures that isolate the same DSH request and execution contract. They do **not** boot the DSH Web Host's shipped preset registry or prove its complete preset compositions; those require the complete Host Loader and remain a separate integration check. The MCP server schemas and registry updates are real stdio exchanges against the pinned DSH MCP client, not inferred from MCP configuration.
