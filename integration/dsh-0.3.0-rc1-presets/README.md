# DSH 0.3.0-rc.1 real-host compatibility fixture

This opt-in integration fixture boots the pinned DSH `0.3.0-rc.1` Host Loader, mounts the shipped Web App preset patches in the real `AgentPresetRegistry`, creates Agents through that registry, and checks captured model requests and tool execution.

## Run

From the repository root:

```sh
npm ci --prefix integration/dsh-0.3.0-rc1-presets
npm run --prefix integration/dsh-0.3.0-rc1-presets verify
```

The fixture pins DSH packages to `0.3.0-rc.1`, Cordis to `4.2.0`, and Windows MCP to `0.2.22` plus the desktop version `0.2.19` under an npm alias. It boots the shipped host using a temporary `cordis.yml`. A test-only overlay disables the HTTP transport and related services that require a running Web server; the preset registry and tool pipeline remain the actual RC1 implementations.

## Coverage

- Loads the shipped base, Web App, and `standard`, `ptc`, `minimal`, and `cordis` preset patches. Adds a deterministic custom preset, fixture tools, and a stdio MCP server.
- Creates Agents through `ctx.agents.create()` and verifies their composed preset through `ctx.agentPresets.composedPreset()`.
- Captures actual LLM provider calls through the public adapter API, including provider, model, messages, tool schemas, and provider-reported input usage. It also exercises a later request after re-enabling disabled tools.
- Uses RC1's `ToolStep.capture(ctx.tools, agent)`, `ctx.tools.get/getAll`, `execution.definition`, and `ctx.tools.execute()` contracts. Standard-style tools and the scoped PTC executor are invoked to verify enabled tools execute and disabled tools are rejected.
- Exercises the production capability manager endpoint and the preset `excludedSkills` budget handling in the regular unit suite.

## Request checks

Each full run captures 12 Agent requests using a local model adapter. Both native and PTC previews must match the captured names and settled records. The fixture checks SDK token allocation, restoring disabled bindings in a fresh Agent, and disabling web_fetch while the route is ready.

Run the same verify command with environment variables set in a fresh shell for each case.

- Set `DCM_FETCH_OFF=1` to simulate an unavailable fetch provider and `DCM_TEAM_OFF=1` for a fresh session with Team mode disabled.
- Set `DCM_WINDOWS_MCP_MODE` to `off`, `lazy`, or `direct` for Windows MCP. Add `DCM_WINDOWS_LEGACY=1` to load the desktop version 0.2.19. On RC1 this version declares the gateway and both bridge schemas even when execution is restricted. The fixture checks declarations and execution independently.
- With 0.2.22 in lazy mode, the initial declaration checks pass but the next-step lookup after windows_desktop fails. Keep this assertion active to detect when the upstream integration works again.

The fixture's optional host services may log pending-plugin warnings because the Web transport is intentionally not started. Its PTC agent workspace is isolated under the OS temporary directory; this validates the real PTC executor and sandbox policy, but not ACL provisioning for arbitrary workspace locations.
