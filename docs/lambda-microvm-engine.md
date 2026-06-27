# AWS Lambda MicroVM engine

A fourth code-execution engine for `@librechat/agents`, implementing the
contract in [SPEC.md](../SPEC.md) on top of
[AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html).

## How it differs from the other engines

AgentCore and Cloudflare expose a **built-in** exec/file API. A Lambda MicroVM
does not — it is a bare, Firecracker-isolated VM. AWS gives you:

- a **control plane** — `RunMicrovm`, `SuspendMicrovm`, `ResumeMicrovm`,
  `TerminateMicrovm`, `CreateMicrovmAuthToken`; and
- a **dedicated HTTPS endpoint** with JWE auth (`X-aws-proxy-auth`).

The application **inside** the VM is yours. So this engine is the "remote
sandbox / ssh-jail" shape SPEC.md anticipated: a **Tier-2** engine whose
data-plane seam is an HTTP client to a small in-VM agent, plus control-plane
lifecycle management (including the distinctive **suspend/resume** for idle
cost savings).

## The two seams

**1. Data plane — the in-VM agent protocol** (`LAMBDA_MICROVM_AGENT_ROUTES`).
You implement this small JSON API once in your MicroVM image (any language),
listening on port 8080:

```
POST {base}/exec         { command, timeoutMs?, cwd?, env? } -> { stdout, stderr, exitCode }
POST {base}/files/read   { path }                            -> 200 { contentBase64 } | 404
POST {base}/files/write  { path, contentBase64 }             -> 200
POST {base}/files/list   { path }                            -> 200 { entries: [{ name, type, size? }] }
POST {base}/files/mkdir  { path }                            -> 200
POST {base}/files/remove { path }                            -> 200
```

`createLambdaMicroVMHttpRuntime({ endpoint, token })` is the reference client.
It maps these onto `LambdaMicroVMRuntime`, which the engine bridges onto
`WorkspaceFS` + `LocalSpawn` — so the whole coding suite works unchanged.

**2. Control plane — lifecycle.** `startLambdaMicroVM` wires run → auth → wait
to the runtime and exposes suspend/resume/terminate. AWS SDK calls are injected
as thunks (no dependency on `@aws-sdk/client-lambda-microvms`):

```ts
import {
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  CreateMicrovmAuthTokenCommand,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import { Run, startLambdaMicroVM } from '@librechat/agents';

const client = new LambdaMicrovmsClient({ region: process.env.AWS_REGION });
const session = await startLambdaMicroVM({
  run: async () => {
    const r = await client.send(
      new RunMicrovmCommand({
        imageIdentifier: process.env.MICROVM_IMAGE_ARN!,
        idlePolicy: {
          autoResumeEnabled: true,
          maxIdleDurationSeconds: 900,
          suspendedDurationSeconds: 300,
        },
      })
    );
    return { microvmId: r.microvmId!, endpoint: r.endpoint! };
  },
  createAuthToken: async (id) => {
    const t = await client.send(
      new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: id,
        expirationInMinutes: 30,
        allowedPorts: [{ allPorts: {} }],
      })
    );
    return t.authToken!['X-aws-proxy-auth'];
  },
  suspend: async (id) => {
    await client.send(new SuspendMicrovmCommand({ microvmIdentifier: id }));
  },
  terminate: async (id) => {
    await client.send(new TerminateMicrovmCommand({ microvmIdentifier: id }));
  },
});

const run = await Run.create({
  runId: 'r1',
  graphConfig: { type: 'standard', llmConfig },
  toolExecution: {
    engine: 'lambda-microvm',
    lambda: { runtime: session.runtime },
  },
});
// ...drive the run... call session.suspend() between idle turns, session.terminate() when done.
```

## Notes & limits

- **You ship the in-VM agent.** The engine is only as capable as the agent
  image you build. The agent runs inside the VM's isolation boundary.
- **No programmatic tool calling** (SPEC.md §10). Narrow the surface further
  with `lambda.codingToolNames`.
- **Synthetic session/files** — `session_id: 'lambda-microvm'`, `files: []`;
  durability is the MicroVM disk (preserved across suspend/resume) (SPEC.md §7).
- **Stall safety** — every agent call is bounded; a suspended VM that never
  auto-resumes surfaces as `WorkspaceClientTimeoutError`, never "file not
  found" (SPEC.md §6.1).
- **`sandboxed: true`** — the MicroVM is the isolation boundary (SPEC.md §12).

## Try it

```bash
npm run lambda              # Part 1: seam smoke test (local HTTP agent, no AWS/LLM)
RUN_AGENT=1 npm run lambda  # Part 2: also drive an LLM through the engine
```

The demo ([src/scripts/lambda_microvm_engine.ts](../src/scripts/lambda_microvm_engine.ts))
starts a local HTTP server implementing the agent protocol so Part 1 runs with
no credentials.

## Conformance (SPEC.md §13)

- ✅ `'lambda-microvm'` added to `ToolExecutionEngine`; `lambda?` block on `ToolExecutionConfig`.
- ✅ Missing `lambda` block throws (`getLambdaMicroVMConfig`).
- ✅ Wired into all three resolvers via the shared external-sandbox adapter.
- ✅ Canonical tool names only; PTC omitted via the allowlist.
- ✅ Tier-2: implements `WorkspaceFS` + `LocalSpawn`, paired in `exec`, suite built from shared local factories.
- ✅ Installed engine tools added to `directToolNames`.
- ✅ `content_and_artifact` with stable `session_id` and honest `files: []`.
- ✅ Client-side backstop; stalls surface as `WorkspaceClientTimeoutError`; HTTP 404 maps to `ENOENT`.
- ✅ Honors `LOCAL_SPAWN_TIMEOUT_MS`.
- ✅ Forwards the shared behavioral knobs.
- ✅ `exec.sandboxed: true`.
- ✅ File checkpointing routes through the engine `WorkspaceFS`; host override wins.
- ✅ Tests exercise real engine logic + a real HTTP server, faking only the MicroVM.
