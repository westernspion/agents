# Bedrock AgentCore Code Interpreter engine

A worked third code-execution engine for `@librechat/agents`, implementing the
contract in [SPEC.md](../SPEC.md). It runs the code-interpreter surface inside an
[Amazon Bedrock AgentCore Code Interpreter](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/code-interpreter-tool.html)
sandbox session.

It is a **Tier-2** engine (SPEC.md §5.2): by supplying one `invoke(name, args)`
seam it inherits the entire local coding suite through `WorkspaceFS` +
`LocalSpawn`, exactly like the Cloudflare Sandbox engine.

## Usage

```ts
import {
  BedrockAgentCoreClient,
  StartCodeInterpreterSessionCommand,
  InvokeCodeInterpreterCommand,
  StopCodeInterpreterSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import {
  Run,
  createBedrockAgentCoreRuntime,
  DEFAULT_CODE_INTERPRETER_ID,
} from '@librechat/agents';

const client = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
const { sessionId } = await client.send(
  new StartCodeInterpreterSessionCommand({
    codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
    name: 'librechat-session',
    sessionTimeoutSeconds: 900,
  })
);

// The ONLY AWS-specific code — bind one invoker to the live session.
const runtime = createBedrockAgentCoreRuntime((name, args) =>
  client.send(
    new InvokeCodeInterpreterCommand({
      codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
      sessionId,
      name,
      arguments: args,
    })
  )
);

const run = await Run.create({
  runId: 'r1',
  graphConfig: { type: 'standard', llmConfig },
  toolExecution: {
    engine: 'bedrock-agentcore',
    bedrock: { runtime, workspaceRoot: '/workspace' },
  },
});

// ...drive the run... then release the session:
await client.send(
  new StopCodeInterpreterSessionCommand({
    codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
    sessionId,
  })
);
```

The host owns session lifecycle (`Start*` / `Stop*`); the runtime is bound to one
live `sessionId`. Supplying a `() => runtime` factory instead of a runtime defers
(and caches) session creation until first use.

## How the seam maps to AgentCore

The engine bridges the LibreChat coding tools onto AgentCore's
`InvokeCodeInterpreter` tool names:

| Seam / tool                                       | AgentCore `name`                | Arguments                          |
| ------------------------------------------------- | ------------------------------- | ---------------------------------- |
| `WorkspaceFS.readFile` / `open`                   | `readFiles`                     | `{ paths }`                        |
| `WorkspaceFS.writeFile`                           | `writeFiles`                    | `{ content: [{ path, text }] }`    |
| `WorkspaceFS.readdir` / dir `stat`                | `listFiles`                     | `{ directoryPath }`                |
| `WorkspaceFS.unlink`                              | `removeFiles`                   | `{ paths }`                        |
| `WorkspaceFS.mkdir`                               | `executeCommand`                | `mkdir -p`                         |
| `LocalSpawn` (bash, compile_check, grep fallback) | `executeCommand`                | `{ command }`                      |
| `execute_code` (py/js/ts)                         | `executeCode`                   | `{ language, code, clearContext }` |
| `execute_code` (other langs)                      | `writeFiles` + `executeCommand` | staged source then run             |

Host-namespace paths (`/workspace/foo.py`) are clamped to the workspace root and
sent to AgentCore as session-relative paths (`foo.py`); escapes throw.

## Notes & limits

- **No programmatic tool calling.** `run_tools_with_code` / `run_tools_with_bash`
  are intentionally omitted (SPEC.md §10). The default
  `BEDROCK_CODING_TOOL_NAMES` is the suite minus PTC; narrow it further with
  `bedrock.codingToolNames` (e.g. a bash-only surface).
- **Synthetic session/files.** Code-exec tools return `session_id:
'bedrock-agentcore'` and `files: []`; durability is the AgentCore workspace,
  not the artifact channel (SPEC.md §7).
- **Stall safety.** Every `invoke` is bounded by a client-side timeout that
  surfaces as `WorkspaceClientTimeoutError` — never mistaken for "file not
  found" (SPEC.md §6.1).
- **`sandboxed: true`** is set — AgentCore provides the isolation boundary, so
  the host-sandbox warning is suppressed (SPEC.md §12).

## Try it

```bash
npm run bedrock              # Part 1: deterministic seam smoke test (no AWS, no LLM)
RUN_AGENT=1 npm run bedrock  # Part 2: also drive an LLM through the engine
```

The demo ([src/scripts/bedrock_agentcore_engine.ts](../src/scripts/bedrock_agentcore_engine.ts))
ships an in-memory AgentCore simulator so Part 1 runs with no credentials.

## Conformance (SPEC.md §13)

- ✅ `'bedrock-agentcore'` added to `ToolExecutionEngine`; `bedrock?` block on `ToolExecutionConfig`.
- ✅ Missing `bedrock` block throws (`getBedrockConfig`).
- ✅ Wired into `resolveLocalToolsForBinding`, `resolveLocalExecutionTools`, `resolveLocalToolRegistry` (shared external-sandbox adapter).
- ✅ Canonical tool names only; PTC omitted via the allowlist.
- ✅ Tier-2: implements `WorkspaceFS` + `LocalSpawn`, paired in `exec`, suite built from shared local factories.
- ✅ Installed engine tools added to `directToolNames`.
- ✅ `content_and_artifact` with stable `session_id` and honest `files: []`.
- ✅ Client-side backstop; stalls surface as `WorkspaceClientTimeoutError`.
- ✅ Honors `LOCAL_SPAWN_TIMEOUT_MS`.
- ✅ Forwards the shared behavioral knobs (timeout, output caps, readOnly, bashAst, checkpointing, compileCheck, …).
- ✅ `exec.sandboxed: true`.
- ✅ File checkpointing routes through the engine `WorkspaceFS`; host override wins.
- ✅ Tests exercise real engine logic, faking only the AgentCore transport.
