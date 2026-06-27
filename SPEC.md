# SPEC: Code Execution Engine Integration Contract

> Status: Draft 1 — defines the contract only. Reference engines: **local** (host process) and **cloudflare-sandbox** (Durable Object bridge). The default **sandbox** (remote Code API) engine is documented as the baseline the seam replaces.

This document specifies the contract a code-execution backend ("engine") must satisfy to provide LibreChat's **code interpreter** surface — `execute_code`, `bash_tool`, programmatic tool calling, and the local coding suite — through `@librechat/agents`.

The intent is that a new engine (e.g. a remote sandbox: Bedrock AgentCore, e2b, Modal, Daytona, an SSH jail) can plug in **without forking any tool factory**, by satisfying the seams defined here. The `cloudflare-sandbox` engine is the existence proof: it reuses every local coding-tool factory unchanged by supplying two adapters.

Keywords **MUST**, **SHOULD**, **MAY** follow RFC 2119.

---

## 1. Scope

In scope:

- How an engine is **selected** and **configured** ([`ToolExecutionConfig`](src/types/tools.ts)).
- The **canonical tool-name set** every engine speaks.
- The two **integration tiers** (thin tool-replacement vs. full coding suite via FS/spawn adapters).
- The **execution seams**: [`WorkspaceFS`](src/tools/local/workspaceFS.ts) and [`LocalSpawn`](src/types/tools.ts).
- The **artifact / session-continuity** contract.
- The **resolution pipeline** that swaps tools at bind time and at execution time.
- The **file-checkpointer** seam.
- The **security** posture each engine inherits or must replace.
- A **conformance checklist** for new engines.

Out of scope (covered elsewhere): message formatting, streaming, graph orchestration, HITL, hooks (except where they intersect the seam). The remote Code API wire protocol (`/exec`) is referenced but not re-specified here.

---

## 2. Concepts & terminology

| Term                     | Meaning                                                                                                                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Engine**               | A backend that runs model-authored code/commands. Selected via `toolExecution.engine`.                                                                                                                                                 |
| **Code-execution tools** | The four shared-session tools in [`CODE_EXECUTION_TOOLS`](src/common/enum.ts): `execute_code`, `bash_tool`, `run_tools_with_code` (PTC), `run_tools_with_bash` (bash PTC).                                                             |
| **Coding suite**         | The file/search/typecheck tools that only the process-based engines expose: `read_file`, `write_file`, `edit_file`, `grep_search`, `glob_search`, `list_directory`, `compile_check` ([`LOCAL_CODING_TOOL_NAMES`](src/common/enum.ts)). |
| **Bundle**               | Coding suite + code-execution tools = [`LOCAL_CODING_BUNDLE_NAMES`](src/common/enum.ts).                                                                                                                                               |
| **Session**              | A (transient) execution context whose `session_id` threads file/state continuity across calls. Tracked in `Graph.sessions` ([`ToolSessionMap`](src/types/tools.ts)).                                                                   |
| **Artifact**             | The second element of a `content_and_artifact` tool return: [`CodeExecutionArtifact`](src/types/tools.ts) `{ session_id?, files? }`.                                                                                                   |
| **Seam**                 | A narrow interface an engine implements so generic factories run against it unchanged: `WorkspaceFS` (I/O) and `LocalSpawn` (process launch).                                                                                          |

---

## 3. Engine selection contract

An engine is selected and configured through one field on `RunConfig` / `ToolNodeOptions`:

```ts
// src/types/tools.ts
export type ToolExecutionEngine = 'sandbox' | 'local' | 'cloudflare-sandbox';

export type ToolExecutionConfig = {
  /** `sandbox` preserves the remote Code API behavior and is the default. */
  engine?: ToolExecutionEngine;
  local?: LocalExecutionConfig;
  cloudflare?: CloudflareSandboxExecutionConfig;
};
```

Rules:

1. `engine` is the discriminant. When omitted or `'sandbox'`, the framework MUST behave exactly as the legacy remote Code API path — no tool swapping occurs.
2. Each non-default engine MUST own a sibling config block (`local`, `cloudflare`, …). A new engine adds a new optional block; it MUST NOT overload another engine's block.
3. When `engine` names a backend whose required config block is absent, resolution MUST throw a clear error (see [`getCloudflareConfig`](src/tools/local/resolveLocalExecutionTools.ts) — `toolExecution.cloudflare is required when engine is "cloudflare-sandbox"`).
4. The config is threaded immutably from `Run` → `Graph` → every `ToolNode` it compiles ([src/run.ts](src/run.ts), [src/tools/ToolNode.ts](src/tools/ToolNode.ts)). Per-Run state derived from it (the file checkpointer) MUST be created once and shared across all ToolNodes of the Run.

### 3.1 The three reference engines

| `engine`             | Backend                           | Execution mechanism                              | Coding suite             | Sessions/files                                                                                             |
| -------------------- | --------------------------------- | ------------------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `sandbox` (default)  | LibreChat Code API (remote HTTP)  | `POST {CODE_BASEURL}/exec`                       | ✗ (code-exec tools only) | Real: stateful `session_id`, `FileRef[]`, multi-tenant cache scoping ([`CodeEnvFile`](src/types/tools.ts)) |
| `local`              | Host machine                      | `child_process.spawn` + `fs/promises`            | ✓                        | Synthetic single session; files live on host FS                                                            |
| `cloudflare-sandbox` | Cloudflare Sandbox Durable Object | RPC bridged through `WorkspaceFS` + `LocalSpawn` | ✓                        | Synthetic (`session_id: 'cloudflare-sandbox'`); files live in DO workspace                                 |

The default `sandbox` engine is the **only** one that implements the rich remote session/file model (`CodeEnvFile` kinds, `storage_session_id`, cache scoping). Process-based engines return a **stable synthetic** `session_id` and an empty `files` array (see [`createCloudflareCodeExecutionTool`](src/tools/cloudflare/CloudflareSandboxTools.ts)); their file durability is the workspace itself, not the artifact channel. A new engine MAY adopt either model — see §7.

---

## 4. Tool-name contract

Tool names are a **public, stable identifier** shared across engines. The same capability MUST use the same name regardless of backend, because downstream consumers (most importantly LibreChat's `getToolIconType`) key rendering and policy on the name.

Single sources of truth in [src/common/enum.ts](src/common/enum.ts):

```ts
CODE_EXECUTION_TOOLS = {
  execute_code,
  bash_tool,
  run_tools_with_code,
  run_tools_with_bash,
}; // shared-session tools
LOCAL_CODING_TOOL_NAMES = [
  read_file,
  write_file,
  edit_file,
  grep_search,
  glob_search,
  list_directory,
  compile_check,
]; // coding suite
LOCAL_CODING_BUNDLE_NAMES = [
  ...LOCAL_CODING_TOOL_NAMES,
  bash_tool,
  execute_code,
  run_tools_with_code,
  run_tools_with_bash,
];
```

Rules:

1. An engine MUST NOT invent a new name for an existing capability. Re-implement under the canonical name (the local engine's `read_file` is a parallel implementation that deliberately shares the name with the remote `ReadFile` tool).
2. Adding a capability to a bundle MUST update `LOCAL_CODING_BUNDLE_NAMES` in the same change; tests pin against this list so silent drift fails.
3. An engine MAY expose a **subset** of the bundle (see `codingToolNames` in §6.2) but MUST NOT rename what it exposes.

---

## 5. Integration tiers

An engine integrates at one of two tiers. **Tier 2 is strongly preferred** when the backend can present file + process semantics, because it inherits the entire coding suite for free.

### 5.1 Tier 1 — thin tool replacement (code-exec only)

The engine provides its own factories for some/all of the four `CODE_EXECUTION_TOOLS` and nothing else. This is for backends that only run code and have no addressable filesystem worth exposing as tools.

Contract: a per-name factory `(name, config) => GenericTool | undefined` returning the engine's tool for a known name, `undefined` otherwise (cf. [`createCloudflareExecutionTool`](src/tools/cloudflare/CloudflareSandboxTools.ts), [`createLocalExecutionTool`](src/tools/local/resolveLocalExecutionTools.ts)). The resolution pipeline (§8) swaps only the names the host had already bound.

### 5.2 Tier 2 — full coding suite via FS + spawn adapters (preferred)

The engine implements two seams — [`WorkspaceFS`](src/tools/local/workspaceFS.ts) (§6.1) and [`LocalSpawn`](src/types/tools.ts) (§6.2) — and packages them into a `LocalExecutionConfig`. Every local coding-tool factory then runs against the engine unchanged: same fuzzy-match `edit_file`, same checkpointer, same syntax-check, same image attachments — only the underlying I/O changes.

This is exactly how `cloudflare-sandbox` works. [`createCloudflareLocalExecutionConfig`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts) maps the Cloudflare config onto a `LocalExecutionConfig`:

```ts
// Tier-2 adapter shape (abridged from createCloudflareLocalExecutionConfig)
{
  cwd: workspaceRoot,
  workspace: { root: workspaceRoot },
  exec: {
    spawn: createCloudflareSpawn(config),       // LocalSpawn → sandbox.exec()
    fs:    createCloudflareWorkspaceFS(config),  // WorkspaceFS → sandbox.{readFile,writeFile,…}
    sandboxed: true,                             // suppresses host-sandbox warning
  },
  shell, timeoutMs, maxOutputChars, env,
  includeCodingTools, compileCheck, readOnly,
  allowDangerousCommands, bashAst, fileCheckpointing,
  maxReadBytes, attachReadAttachments, maxAttachmentBytes, postEditSyntaxCheck,
}
```

The engine then builds the bundle by calling the **shared local factories** with that config — `createLocalReadFileTool`, `createLocalWriteFileTool`, `createLocalEditFileTool`, `createLocalGrepSearchTool`, `createLocalGlobSearchTool`, `createLocalListDirectoryTool`, `createCompileCheckTool` (see [`createCloudflareCodingTools`](src/tools/cloudflare/CloudflareSandboxTools.ts)). Only `bash_tool` / `execute_code` / PTC are re-implemented because they need engine-native command execution.

---

## 6. Execution seams

### 6.1 `WorkspaceFS` — the I/O seam

```ts
// src/tools/local/workspaceFS.ts
export interface WorkspaceFS {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  writeFile(
    path: string,
    content: string | Buffer,
    options?: WriteFileOptions
  ): Promise<void>;
  stat(path: string): Promise<Stats>;
  readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<ReaddirEntry[]>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string, options?: MakeDirectoryOptions): Promise<void>;
  realpath(path: string): Promise<string>;
  unlink(path: string): Promise<void>;
  open(path: string, flags: 'r'): Promise<FileHandle>; // low-level read for binary detection
}
```

Rules:

1. **Path semantics belong to the implementation.** The local engine treats paths as host paths; a remote engine treats them as remote-namespace paths. Tool factories pass strings through without inspecting them. An engine MUST clamp/resolve paths to its workspace root (cf. [`toSandboxPath`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts), which throws on escape).
2. **Keep the surface minimal.** Do not mirror all of `fs/promises`. Add a method only when a tool genuinely needs it.
3. **`stat` must distinguish file vs. directory** via a `Stats`-shaped object (`isFile()`, `isDirectory()`, `isSymbolicLink()`, `size`). Synthesize one if the backend lacks native stat (cf. [`createStats`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts)).
4. **Timeout vs. absence — the critical correctness rule.** A remote FS RPC that stalls MUST surface as [`WorkspaceClientTimeoutError`](src/tools/local/workspaceFS.ts) (`code: 'WORKSPACE_CLIENT_TIMEOUT'`), **never** as a generic failure. Callers treat generic FS errors as "file not found" (pre-read before overwrite, stat before snapshot); a stalled read mistaken for absence would overwrite a real file or snapshot it as empty. Every uncancellable remote RPC SHOULD therefore be wrapped in a client-side backstop timeout (cf. [`withClientTimeout`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts)).
5. The default host implementation is [`nodeWorkspaceFS`](src/tools/local/workspaceFS.ts); engines that don't override `exec.fs` inherit it.

### 6.2 `LocalSpawn` — the process seam

```ts
// src/types/tools.ts
export type LocalSpawn = (
  command: string,
  args: string[],
  options: import('child_process').SpawnOptions
) => import('child_process').ChildProcessWithoutNullStreams;
```

Rules:

1. The return value MUST be a `ChildProcess`-shaped object whose `stdout`/`stderr` emit `data` events and that emits a `close` event (with `exitCode`, `signal`) when finished. It need not be a real OS process — `cloudflare-sandbox` returns an `EventEmitter` shim driven by `sandbox.exec()` (see [`createCloudflareSpawn`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts)).
2. `kill(signal?)` MUST abort the underlying work and emit `close`. The shim composes this with an `AbortController`.
3. The engine MUST honor the per-call timeout passed via the `LOCAL_SPAWN_TIMEOUT_MS` symbol on `options` (falling back to the engine default). For uncancellable backends, layer an **in-sandbox** `timeout(1)` wrapper _and_ a **client-side** backstop (`outerTimeoutMs` > in-sandbox > tool timeout) so a stalled RPC can't outlast the run.
4. **Pair `spawn` and `fs` together (mandatory for non-host engines).** Some helpers — notably the `execute_code` non-bash temp-file write — stage source via the engine's FS before invoking spawn. If `spawn` points at a remote runtime but `fs` is left as host `fs/promises`, temp source written to the host `/tmp` is invisible to the remote interpreter and `py`/`js`/`ts`/… executions fail. An engine overriding `spawn` MUST also override `fs`. (Bash-style executions don't stage temp files and are unaffected.)

### 6.3 Signal awareness

Some transports can consume an `AbortSignal` in exec options and some cannot. The seam advertises this with `CloudflareSandboxRuntime.supportsExecSignal`. When false, host code MUST strip any `signal` before the RPC (native DO RPC fails to clone it) and rely on the client-side timeout for cancellation. A new engine's runtime interface SHOULD expose the same capability flag.

---

## 7. Artifact & session-continuity contract

Every code-execution tool MUST use `responseFormat: 'content_and_artifact'` and return a two-element tuple:

```ts
return [
  formattedOutput, // string the model sees
  { session_id, files } satisfies CodeExecutionArtifact, // harvested by ToolNode
];
```

Rules:

1. **Output formatting** SHOULD match the established shape so the model sees consistent results across engines: `stdout:` / `stderr:` sections, an explicit empty-stdout reminder, `exit_code` when non-zero, optional `timed_out`/`working_directory` (cf. [`formatCloudflareOutput`](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts) and the Code API formatter in [`CodeExecutor`](src/tools/CodeExecutor.ts)).
2. **`session_id`** is the continuity key. ToolNode harvests it from the artifact into `Graph.sessions` ([`ToolSessionMap`](src/types/tools.ts)) and injects it into the next code-exec call. Remote engines with real sessions (default `sandbox`) return the backend's session id; process-based engines return a **stable synthetic** value (`'cloudflare-sandbox'`). Either is conformant as long as it's stable per logical session.
3. **`files`** carries [`FileRef[]`](src/types/tools.ts) for engines that produce downloadable artifacts. Engines whose durability is the workspace itself MUST return `files: []` (not omit-then-fabricate). Do **not** advertise file refs the host can't fetch.
4. The remote file model (`CodeEnvFile` discriminated on `kind: 'skill' | 'agent' | 'user'`, `storage_session_id`, `resource_id`, cache versioning) is **specific to the default Code API engine**. A new engine adopting real file artifacts MUST honor the storage-id vs. resource-id distinction documented on [`CodeEnvFileBase`](src/types/tools.ts) and the `CodeEnvKind` cache-scoping semantics; a new engine without that model MUST stay in the synthetic-session lane.

---

## 8. Resolution pipeline

Three pure functions key off `toolExecution` to swap tools at the right lifecycle points. A new engine MUST be wired into all three (they branch on `engine`). See [src/tools/local/resolveLocalExecutionTools.ts](src/tools/local/resolveLocalExecutionTools.ts).

| Function                      | When                                                  | Responsibility                                                                                                                                                                                         |
| ----------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolveLocalToolsForBinding` | Tool **bind** time (what the LLM is told it can call) | Merge/replace engine tools into the bound set so the schema the model sees matches the engine. Tier-2 merges the full coding suite; Tier-1 replaces only `CODE_EXECUTION_TOOLS` names already present. |
| `resolveLocalExecutionTools`  | `ToolNode` **construction** (what actually executes)  | Build the engine's `toolMap`; return `directToolNames` and an optional `fileCheckpointer`.                                                                                                             |
| `resolveLocalToolRegistry`    | Tool-search registry assembly                         | Add the coding-tool **definitions** so deferred/searchable tools resolve, honoring any `codingToolNames` allowlist.                                                                                    |

Key outputs of `resolveLocalExecutionTools`:

1. **`directToolNames: Set<string>`** — names that MUST bypass event-driven dispatch and execute **in-process** through the ToolNode's direct path (so they run against the engine's `spawn`/`fs`, and so host PreToolUse/HITL policy hooks still gate them). Every engine tool the function installs MUST be added to this set.
2. **`fileCheckpointer?: LocalFileCheckpointer`** — present only when checkpointing is enabled (config flag or host-supplied instance). See §9.
3. **Idempotent install** — when the Tier-2 bundle already created `bash_tool`/`execute_code`/PTC, the `CODE_EXECUTION_TOOLS` replacement loop MUST skip them (re-creating would discard bundle-wired shared state — see the comment block at [resolveLocalExecutionTools.ts:344](src/tools/local/resolveLocalExecutionTools.ts)).

`ToolNode` consumes these: it stores `directToolNames`, exposes the checkpointer via `getFileCheckpointer()`, and re-resolves lazily for event-driven mode ([src/tools/ToolNode.ts](src/tools/ToolNode.ts)).

---

## 9. File-checkpointer seam

To support "undo a failed batch of edits", Tier-2 engines integrate the checkpointer:

```ts
// src/types/tools.ts
export interface LocalFileCheckpointer {
  captureBeforeWrite(absolutePath: string): Promise<void>; // idempotent; records "absent" for creates
  rewind(): Promise<number>; // restores snapshots; returns count
  capturedPaths(): string[];
}
```

Rules:

1. The checkpointer reads/writes through the **engine's `WorkspaceFS`**, not host `fs` (cf. `createLocalFileCheckpointer({ fs: createCloudflareWorkspaceFS(config) })`).
2. It MUST be created **once per Run** and shared across every ToolNode (the Graph threads one instance; without sharing, multi-agent graphs get private checkpointers and `Run.rewindFiles()` can't reach them — see the note on `ToolNodeOptions.fileCheckpointer` in [src/types/tools.ts](src/types/tools.ts)).
3. A host-supplied checkpointer (`args.fileCheckpointer`) MUST win over the bundle's auto-created one.
4. Surfaced to hosts via [`Run.getFileCheckpointer()` / `Run.rewindFiles()`](src/run.ts).
5. Because `captureBeforeWrite` does a pre-read, the §6.1 timeout-vs-absence rule is load-bearing here: a stalled read MUST NOT be snapshotted as "absent".

---

## 10. Programmatic tool calling (PTC) seam

`run_tools_with_code` / `run_tools_with_bash` let model-authored code call back into host tools mid-execution. Each engine supplies its own PTC tool because the round-trip is engine-native:

- Default `sandbox`: HTTP continuation protocol against the Code API ([`ProgrammaticExecutionResponse`](src/types/tools.ts) with `status: 'tool_call_required'`, `continuation_token`, `PTCToolCall[]` → `PTCToolResult[]`).
- `cloudflare-sandbox`: generates an in-sandbox helper that emits tool-call requests, executed via `sandbox.exec()` ([`CloudflareProgrammaticToolCalling`](src/tools/cloudflare/CloudflareProgrammaticToolCalling.ts)).

Contract: a PTC tool MUST drive inner tool calls through the host's tool pipeline (respecting `maxRoundTrips`), return a `content_and_artifact` tuple, and reuse the shared schema/description constants (`ProgrammaticToolCallingSchema`, etc.) so the model-facing surface is identical across engines. An engine MAY omit PTC by excluding it from its exposed names.

---

## 11. Behavioral knobs (shared config contract)

These fields appear on `LocalExecutionConfig` and are mirrored onto `CloudflareSandboxExecutionConfig`. A Tier-2 engine SHOULD accept and forward all of them so behavior is uniform across engines:

| Field                                                           | Contract                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------ | -------------------------------------- |
| `timeoutMs`                                                     | Default per-call timeout. Layer in-sandbox + client backstop for remote engines.         |
| `maxOutputChars`                                                | Max stdout/stderr surfaced to the model (head+tail truncation).                          |
| `maxSpawnedBytes`                                               | OOM backstop: kill the process tree past this many streamed bytes.                       |
| `includeCodingTools`                                            | Tier-2 toggle for the file/search suite. Default true.                                   |
| `codingToolNames`                                               | Optional allowlist subset of the bundle (e.g. bash-only surface without `execute_code`). |
| `readOnly`                                                      | Block mutating shell commands.                                                           |
| `allowDangerousCommands`                                        | Permit commands the validator otherwise blocks.                                          |
| `bashAst`                                                       | `'off'                                                                                   | 'auto' | 'strict'` tree-sitter-bash validation. |
| `fileCheckpointing`                                             | Enable §9 checkpointer.                                                                  |
| `compileCheck`                                                  | `compile_check` command + timeout.                                                       |
| `postEditSyntaxCheck`                                           | `'off'                                                                                   | 'auto' | 'strict'` per-file check after edits.  |
| `attachReadAttachments` / `maxReadBytes` / `maxAttachmentBytes` | `read_file` binary/image embedding behavior.                                             |
| `env`, `shell`, `workspace.root`                                | Execution environment.                                                                   |

---

## 12. Security model

1. The regex command validators (`dangerousCommandPatterns`, destructive-op patterns, etc.) and the workspace policy hook are **best-effort tripwires**, not a security boundary. They MUST NOT be relied on against an adversarial model.
2. The **hard boundary** is an actual sandbox: host `local` uses `local.sandbox.enabled: true` (`@anthropic-ai/sandbox-runtime`); remote engines (`cloudflare-sandbox`) are inherently isolated and set `exec.sandboxed: true` to suppress the host-sandbox warning while keeping it for plain `child_process` execution.
3. A new engine that provides its own isolation MUST set `sandboxed: true`; one that shells out on an unprotected host MUST surface the warning (i.e. leave it false).
4. Path clamping (§6.1) is a correctness + containment requirement, independent of the sandbox boundary.

---

## 13. Conformance checklist

A new engine `X` is conformant when:

- [ ] Adds `'X'` to [`ToolExecutionEngine`](src/types/tools.ts) and an `X?: XExecutionConfig` block on `ToolExecutionConfig`.
- [ ] Resolution throws a clear error when `engine === 'X'` but the `X` config block is missing.
- [ ] Wired into all three resolvers: `resolveLocalToolsForBinding`, `resolveLocalExecutionTools`, `resolveLocalToolRegistry`.
- [ ] Uses only **canonical tool names** (§4); any bundle change updates `LOCAL_CODING_BUNDLE_NAMES`.
- [ ] **Tier 2:** implements `WorkspaceFS` + `LocalSpawn`, pairs them in `exec`, and builds the suite via the shared local factories. **Tier 1:** implements a `(name, config) => GenericTool | undefined` factory for its code-exec tools.
- [ ] Every installed engine tool is added to `directToolNames`.
- [ ] Code-exec tools return `content_and_artifact` with a stable `session_id` and honest `files`.
- [ ] Remote/uncancellable I/O wrapped in a client-side backstop; stalls surface as `WorkspaceClientTimeoutError`, never as absence.
- [ ] Honors `LOCAL_SPAWN_TIMEOUT_MS` and the layered timeout model.
- [ ] Forwards the §11 behavioral knobs.
- [ ] Sets `exec.sandboxed` truthfully (§12).
- [ ] If checkpointing: creates one checkpointer per Run, over the engine's `WorkspaceFS`, host override wins, reachable via `Run.rewindFiles()`.
- [ ] Tests follow the repo philosophy (real SDK exports, spies over mocks; mock only the external backend transport).

---

## 14. Reference map

| Contract point    | `local` (host)                                                       | `cloudflare-sandbox` (DO bridge)                                                                                  |
| ----------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Config block      | `LocalExecutionConfig`                                               | `CloudflareSandboxExecutionConfig`                                                                                |
| FS seam           | `nodeWorkspaceFS` ([workspaceFS.ts](src/tools/local/workspaceFS.ts)) | `createCloudflareWorkspaceFS` ([engine](src/tools/cloudflare/CloudflareSandboxExecutionEngine.ts))                |
| Spawn seam        | native `child_process.spawn`                                         | `createCloudflareSpawn` (EventEmitter shim over `sandbox.exec`)                                                   |
| Tier-2 adapter    | n/a (host is the baseline)                                           | `createCloudflareLocalExecutionConfig`                                                                            |
| Suite factory     | `createLocalCodingTools` / `…ToolBundle`                             | `createCloudflareCodingTools` / `…ToolBundle`                                                                     |
| Code-exec factory | `createLocalExecutionTool`                                           | `createCloudflareExecutionTool`                                                                                   |
| PTC               | `createLocalProgrammaticToolCallingTool`                             | `createCloudflareProgrammaticToolCallingTool`                                                                     |
| Runtime interface | —                                                                    | `CloudflareSandboxRuntime` (`exec`/`readFile`/`writeFile`/`mkdir`/`listFiles`/`deleteFile`, `supportsExecSignal`) |

Companion docs: [docs/cloudflare-sandbox-tools.md](docs/cloudflare-sandbox-tools.md).
