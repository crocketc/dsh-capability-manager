# DSH 0.3.0-rc.2 real-host compatibility fixture

This opt-in integration fixture boots the pinned DSH `0.3.0-rc.2` Host Loader, mounts the shipped Web App preset patches in the real `AgentPresetRegistry`, creates Agents through that registry, and checks captured model requests and tool execution.

## Run

From the repository root:

```sh
npm ci --prefix integration/dsh-0.3.0-rc2-presets
npm run --prefix integration/dsh-0.3.0-rc2-presets verify
```

The fixture pins DSH packages to `0.3.0-rc.2`, Cordis to `4.2.0`, and Windows MCP to `0.2.22` plus the desktop version `0.2.19` under an npm alias. It boots the shipped host using a temporary `cordis.yml`. A test-only overlay disables the HTTP transport and related services that require a running Web server; the preset registry and tool pipeline remain the actual RC2 implementations.

## RC2 changes covered

- RC2 ships compiled `lib/` outputs and the tool source scanner reads only `lib/`, so the fixture observes the real shipped tool declarations instead of TypeScript sources.
- Loads the shipped `cua.patch.yml` overlay in addition to the base and Web App patches. RC2 graduates CUA from the retired experimental bundle into the default Web App composition, so the fixture exercises the same `ui-cua` and `cua-runtime` rows the desktop host mounts.
- The shipped CUA rows use `!!js` platform expressions. The desktop loader evaluates them when an entry activates, while boot overlay rows keep them inert, so the fixture interpolates the expressions and sets the `ui-cua` row `enabled: true`, mirroring the desktop profile patch.
- The PTC preset must expose the graduated `cua` SDK binding attributed to the official `@deepseek-ai/dsh-cua` package, and the native presets must carry the `cua_run_code` program executor. The settled records must attribute both rows to the builtin group.
- RC2 registers both CUA tools per Agent after `agent/created`, so lease-scope previews never see them. The capability manager probes one transient Agent per preset composition and merges the extra definitions, keeping the budget in parity with the captured request; the source scanner reads registry constructors and include pipelines as package declarations so the settled rows attribute to the builtin group.
- RC2 ignores an `agents` block in the Agent Loop configuration with a warning; the fixture keeps no such block.
## Coverage

- Loads the shipped base, Web App, CUA, and `standard`, `ptc`, `minimal`, and `cordis` preset patches. Adds a deterministic custom preset, fixture tools, and a stdio MCP server. The shipped `chat` preset patch stays unmounted, matching the RC1 fixture for version comparison.
- Creates Agents through `ctx.agents.create()` and verifies their composed preset through `ctx.agentPresets.composedPreset()`.
- Captures actual LLM provider calls through the public adapter API, including provider, model, messages, tool schemas, and provider-reported input usage. It also exercises a later request after re-enabling disabled tools.
- Uses RC2's `ToolStep.capture(ctx.tools, agent)`, `ctx.tools.get/getAll`, `execution.definition`, and `ctx.tools.execute()` contracts. Standard-style tools and the scoped PTC executor are invoked to verify enabled tools execute and disabled tools are rejected.
- Exercises the production capability manager endpoint and the preset `excludedSkills` budget handling in the regular unit suite.

## Request checks

Each full run captures 12 Agent requests using a local model adapter. Both native and PTC previews must match the captured names and settled records. The fixture checks SDK token allocation, restoring disabled bindings in a fresh Agent, and disabling web_fetch while the route is ready.

Run the same verify command with environment variables set in a fresh shell for each case.

- Set `DCM_FETCH_OFF=1` to simulate an unavailable fetch provider and `DCM_TEAM_OFF=1` for a fresh session with Team mode disabled.
- Set `DCM_WINDOWS_MCP_MODE` to `off`, `lazy`, or `direct` for Windows MCP. Add `DCM_WINDOWS_LEGACY=1` to load the desktop version 0.2.19. On RC2 this version declares the gateway and both bridge schemas even when execution is restricted. The fixture checks declarations and execution independently.
- With 0.2.22 in lazy mode, the initial declaration checks pass but the next-step lookup after windows_desktop fails. Keep this assertion active to detect when the upstream integration works again.

The fixture's optional host services may log pending-plugin warnings because the Web transport is intentionally not started. Its PTC agent workspace is isolated under the OS temporary directory; this validates the real PTC executor and sandbox policy, but not ACL provisioning for arbitrary workspace locations.
