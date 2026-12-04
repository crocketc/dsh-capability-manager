# DSH 0.2.2-rc.5 request/execute fixture

This opt-in fixture loads the published `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-system-prompt`, and `@deepseek-ai/dsh-tool-executor-ptc` packages at the pinned `0.2.2-rc.5` version. It exercises the production `resolve()` result, prompt assembly, native `ToolExecutionPipeline`, and PTC SDK/bindings. It does not run as part of the root `npm test` suite.

Run from the repository root:

```powershell
npm ci --prefix integration/dsh-rc5
npm run --prefix integration/dsh-rc5 verify
```

The five scopes are synthetic fixtures that isolate the same DSH request and execution contract. They do **not** boot the DSH Web Host's shipped preset registry or prove the full `standard`, `ptc`, `minimal`, `cordis` preset compositions; those require the complete Host Loader and are a remaining integration check.
