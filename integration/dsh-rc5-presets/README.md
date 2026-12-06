# DSH `0.2.2-rc.5` real preset fixture

This opt-in integration fixture boots the exact `0.2.2-rc.5` Host Loader, mounts the shipped Web App preset patches into the real `AgentPresetRegistry`, creates Agents through the registry, and checks request declarations and execution for their composed tools.

## Run

From the repository root:

```sh
npm ci --prefix integration/dsh-rc5-presets
npm run --prefix integration/dsh-rc5-presets verify
```

The package pins `@deepseek-ai/dsh-app-boot`, `dsh-base`, `dsh-web-app`, `dsh-agent-preset`, `dsh-agent-preset-registry`, and `dsh-llm` to `0.2.2-rc.5` (and Cordis to `4.1.0`). The fixture calls the shipped `boot()` API with a temporary `cordis.yml`; it does not emulate the registry or instantiate Agent scopes directly.

To include Windows MCP session gates, point `DCM_WINDOWS_MCP_ENTRY` at the installed `dsh-windows-mcp` 0.2.18 `lib/index.js`. Run `verify` once each with `DCM_WINDOWS_MCP_MODE` set to `off`, `lazy`, and `direct`. The fixture loads the real plugin and uses its fresh-session defaults in the temporary profile. A deterministic stdio server provides the bridge schemas. The fixture compares the budget and first captured request in each preset.

## What is composed and tested

- The fixture loads the actual `dsh-base/cordis.patch.yml`, `dsh-web-app/cordis.patch.yml`, and each shipped `dsh-web-app/presets/{standard,ptc,minimal,cordis}.patch.yml`.
- It adds one deterministic `fixture-tools` plugin and a stdio MCP server to each published preset. It inserts a `custom` preset and applies a later config replacement for `standard` to enable `apply_patch`. The fixture checks the override in the captured request and budget.
- The real registry lists and mounts `standard`, `ptc`, `minimal`, `cordis`, and `custom`. `ctx.agents.create()` constructs each Agent, and `ctx.agentPresets.composedPreset(agent.ctx)` confirms which registry composition that Agent joined.
- A deterministic mock `LlmAdapter` is registered through the public `ctx.llm.registerAdapter()` API. Each Agent receives two `followup()` messages and is awaited with `whenIdle()`. The adapter captures detached copies of the actual request's provider, model, messages, and tool schemas, then returns a fixed text/stop response. The fixture asserts exactly one tool-bearing Agent request per followup for all five preset compositions (10 requests total). The DSH session-title plugin also makes a separate tool-less auxiliary model call; it is captured, but does not count as an Agent request.
- For `standard`, `minimal`, `cordis`, and `custom`, each captured Agent request declares `fixture_enabled` and omits `fixture_disabled`. For `ptc`, each request exposes only `run_code`, and its actual request messages include the enabled PTC SDK binding while omitting the disabled binding.
- The fixture also applies production `applyScopedToolVisibility` to disable `fixture_disabled`, then directly runs `ctx.tools.resolve()` and `ctx.systemPrompt.assemble()` as independent seam checks. It checks the same ON/OFF declaration behavior there.
- For `standard`, `minimal`, `cordis`, and `custom`, the fixture checks `ctx.tools.executable()` and calls `ctx.tools.execute()` through the Host Loader's native executor. ON reaches the registered tool body; OFF returns an error and never reaches it.
- For `ptc`, the fixture checks the same executable lookup, then uses the actual scoped PTC executor and Node runtime through `ctx.tools.execute({ name: 'run_code' })`. The ON SDK binding reaches the tool body; attempting the omitted OFF binding fails and never reaches it.

## Host overlay boundary

The real Web App patch normally expects a running web host. This fixture does not start the HTTP transport, so it applies one additional test-only overlay disabling exactly `webserver`, `web-runtime`, and `connection`. All other base and Web App plugins load normally; the original four preset declarations and all their plugin rows remain mounted. The Host Loader reports nine Web-only entries as pending because their services are absent. Those pending services are unrelated to preset registry composition, tool resolution, prompt assembly, or the native/PTC tool execution paths checked here.

The fixture writes its temporary profile and helper plugin under its own package directory so Node resolves the pinned `node_modules` exactly as the Host Loader expects. It removes the temporary profile and session workspace after the run and releases the mock adapter registration.

The actual Agent session uses a separate workspace under the operating system's temporary directory. This avoids Windows ACL grant failures seen when the PTC sandbox tries to prepare a `workspace-write` grant for a repository checkout path. The fixture still exercises the real PTC executor with the DSH sandbox policy active; it does not validate ACL provisioning for arbitrary user workspaces.
