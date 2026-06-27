/**
 * src/scripts/lambda_microvm_engine.ts
 *
 * Demonstrates integrating AWS Lambda MicroVMs as a code-execution engine,
 * against the contract in SPEC.md. Unlike AgentCore (which ships a built-in
 * code-interpreter API), a Lambda MicroVM is a bare isolated VM: AWS gives you
 * the control plane (RunMicrovm / Suspend / Resume / Terminate +
 * CreateMicrovmAuthToken) and an HTTPS endpoint — the app inside the VM is
 * YOURS. So this is a Tier-2 engine whose data-plane seam is an HTTP client to
 * a small in-VM agent (see LAMBDA_MICROVM_AGENT_ROUTES).
 *
 * To run WITHOUT AWS, the script starts a local HTTP server that implements the
 * in-VM agent protocol against a temp dir (validating the X-aws-proxy-auth
 * token), then points the engine at it. The commented block at the bottom shows
 * the live swap to a real MicroVM via @aws-sdk/client-lambda-microvms.
 *
 * Part 1 (always runs): deterministic seam smoke test (no LLM).
 * Part 2 (RUN_AGENT=1): a full agent run driven by an LLM.
 *
 * Run with: `npm run lambda` or `RUN_AGENT=1 npm run lambda`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();
import { createServer } from 'http';
import type { Server, IncomingMessage, ServerResponse } from 'http';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { spawn } from 'child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'fs/promises';
import { HumanMessage } from '@langchain/core/messages';
import type * as t from '@/types';
import {
  createLambdaMicroVMHttpRuntime,
  createLambdaMicroVMCodingTools,
  createLambdaMicroVMWorkspaceFS,
  executeLambdaBash,
  executeLambdaCode,
  formatLambdaOutput,
} from '@/tools/lambda';

const LOGICAL_ROOT = '/workspace';
const FAKE_TOKEN = 'demo-jwe-token';

function sh(
  command: string,
  cwd: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolvePromise) => {
    const child = spawn('bash', ['-lc', command], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
    child.on('close', (code) =>
      resolvePromise({ stdout, stderr, exitCode: code ?? 0 })
    );
    child.on('error', (error) =>
      resolvePromise({ stdout, stderr: String(error), exitCode: 1 })
    );
  });
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () =>
      resolvePromise(
        raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>)
      )
    );
  });
}

/**
 * Local stand-in for the in-VM agent: an HTTP server implementing
 * LAMBDA_MICROVM_AGENT_ROUTES against a temp dir. MicroVM-absolute paths
 * (/workspace/...) map onto the temp dir. Runs code on the host — it stands in
 * for the integration wiring, not the MicroVM isolation.
 */
function startAgentServer(
  root: string
): Promise<{ server: Server; port: number }> {
  const toHost = (vmPath: string): string => {
    const rel = vmPath.replace(/^\/workspace\/?/, '');
    return resolve(root, rel === '' ? '.' : rel);
  };
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      if (req.headers['x-aws-proxy-auth'] !== FAKE_TOKEN) {
        send(res, 401, { error: 'missing or invalid X-aws-proxy-auth' });
        return;
      }
      const body = await readBody(req);
      const url = req.url ?? '';
      try {
        if (url === '/exec') {
          const cwd = body.cwd != null ? toHost(String(body.cwd)) : root;
          await mkdir(cwd, { recursive: true }).catch(() => undefined);
          // A real MicroVM has a real `/workspace`; the host simulator remaps
          // any MicroVM-absolute paths embedded in the command to the temp dir.
          const command = String(body.command).split('/workspace').join(root);
          send(res, 200, await sh(command, cwd));
          return;
        }
        if (url === '/files/read') {
          try {
            const buf = await readFile(toHost(String(body.path)));
            send(res, 200, { contentBase64: buf.toString('base64') });
          } catch {
            send(res, 404, { error: 'not found' });
          }
          return;
        }
        if (url === '/files/write') {
          const host = toHost(String(body.path));
          await mkdir(dirname(host), { recursive: true });
          await writeFile(
            host,
            Buffer.from(String(body.contentBase64), 'base64')
          );
          send(res, 200, { ok: true });
          return;
        }
        if (url === '/files/list') {
          const host = toHost(String(body.path));
          const dirents = await readdir(host, { withFileTypes: true });
          const entries = await Promise.all(
            dirents.map(async (d) => {
              const info = await stat(join(host, d.name)).catch(
                () => undefined
              );
              return {
                name: d.name,
                type: d.isDirectory() ? 'directory' : 'file',
                size: info?.size,
              };
            })
          );
          send(res, 200, { entries });
          return;
        }
        if (url === '/files/mkdir') {
          await mkdir(toHost(String(body.path)), { recursive: true });
          send(res, 200, { ok: true });
          return;
        }
        if (url === '/files/remove') {
          await rm(toHost(String(body.path)), { recursive: true, force: true });
          send(res, 200, { ok: true });
          return;
        }
        send(res, 404, { error: `unknown route: ${url}` });
      } catch (error) {
        send(res, 500, { error: String(error) });
      }
    })();
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port =
        typeof address === 'object' && address != null ? address.port : 0;
      resolvePromise({ server, port });
    });
  });
}

async function seamSmokeTest(
  lambda: t.LambdaMicroVMExecutionConfig
): Promise<void> {
  console.log('\n====== PART 1: seam smoke test (no LLM) ======');
  const fs = createLambdaMicroVMWorkspaceFS(lambda);

  await fs.writeFile(
    `${LOGICAL_ROOT}/notes/hello.txt`,
    'Hello from a MicroVM\n'
  );
  const readBack = await fs.readFile(`${LOGICAL_ROOT}/notes/hello.txt`, 'utf8');
  console.log(`write_file + read_file -> ${JSON.stringify(readBack)}`);

  const listing = await fs.readdir(LOGICAL_ROOT);
  console.log(`list_directory -> ${JSON.stringify(listing)}`);

  const pyResult = await executeLambdaCode(
    { lang: 'py', code: 'print(6 * 7)' },
    lambda
  );
  console.log(
    `execute_code(py) ->\n${formatLambdaOutput(pyResult, LOGICAL_ROOT)}`
  );

  const bashResult = await executeLambdaBash('wc -l < notes/hello.txt', lambda);
  console.log(`bash_tool ->\n${formatLambdaOutput(bashResult, LOGICAL_ROOT)}`);

  const toolNames = createLambdaMicroVMCodingTools(lambda).map((tl) => tl.name);
  console.log(`coding suite exposed: ${toolNames.join(', ')}`);

  const expectations: Array<[string, boolean]> = [
    ['read-after-write', readBack.trim() === 'Hello from a MicroVM'],
    ['execute_code prints 42', pyResult.stdout.includes('42')],
    ['bash counts 1 line', bashResult.stdout.trim().startsWith('1')],
    ['no PTC in suite', !toolNames.includes('run_tools_with_code')],
  ];
  const failures = expectations
    .filter(([, pass]) => !pass)
    .map(([label]) => label);
  if (failures.length > 0) {
    throw new Error(`seam smoke test failed: ${failures.join('; ')}`);
  }
  console.log(
    '✅ seam smoke test passed — MicroVM HTTP agent bridges the Tier-2 contract'
  );
}

async function agentRun(lambda: t.LambdaMicroVMExecutionConfig): Promise<void> {
  console.log('\n====== PART 2: agent run (RUN_AGENT=1) ======');
  const { getArgs } = await import('@/scripts/args');
  const { getLLMConfig } = await import('@/utils/llmConfig');
  const { Run } = await import('@/run');
  const { userName, provider } = await getArgs();

  const runConfig: t.RunConfig = {
    runId: 'lambda-microvm-1',
    graphConfig: {
      type: 'standard',
      llmConfig: getLLMConfig(provider),
      instructions:
        'You are a coding assistant whose tools run inside an AWS Lambda MicroVM ' +
        `sandbox. Prefer the smallest tool that gets the job done. Address the user as ${userName}.`,
    },
    toolExecution: { engine: 'lambda-microvm', lambda },
    returnContent: true,
    skipCleanup: true,
  };
  const run = await Run.create<t.IState>(runConfig);

  const userMessage = new HumanMessage(
    `Hi, I'm ${userName}. Using your sandbox tools: (1) write primes.py that ` +
      'prints the first 10 primes; (2) run it with execute_code; (3) list the ' +
      'directory. Summarise what you did.'
  );
  const streamConfig = {
    configurable: { provider, thread_id: 'lambda-microvm-thread-1' },
    streamMode: 'values',
    version: 'v2' as const,
  };
  console.log('====== USER ======\n' + userMessage.content + '\n');
  await run.processStream({ messages: [userMessage] }, streamConfig);
  console.log('\n====== AGENT RUN COMPLETE ======');
}

async function main(): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), 'lc-lambda-microvm-'));
  console.log(`[lambda_microvm] agent workspace: ${workspace}`);
  const { server, port } = await startAgentServer(workspace);
  console.log(`[lambda_microvm] in-VM agent listening on 127.0.0.1:${port}`);

  // The data-plane seam: an HTTP client to the MicroVM endpoint. Here the
  // endpoint is the local agent; live wiring is shown below.
  const runtime = createLambdaMicroVMHttpRuntime({
    endpoint: `http://127.0.0.1:${port}`,
    token: FAKE_TOKEN,
    timeoutMs: 30_000,
  });

  const lambda: t.LambdaMicroVMExecutionConfig = {
    runtime,
    workspaceRoot: LOGICAL_ROOT,
    timeoutMs: 30_000,
    bashAst: 'auto',
  };

  try {
    await seamSmokeTest(lambda);
    if (process.env.RUN_AGENT === '1') {
      await agentRun(lambda);
    } else {
      console.log(
        '\n(Set RUN_AGENT=1 to also drive an LLM through the engine.)'
      );
    }
  } finally {
    server.close();
    await rm(workspace, { recursive: true, force: true });
  }
}

/*
 * ---------------------------------------------------------------------------
 * LIVE Lambda MicroVM wiring — swap the local agent for a real MicroVM. Build a
 * MicroVM image whose app implements LAMBDA_MICROVM_AGENT_ROUTES on port 8080,
 * then:
 *
 *   import {
 *     LambdaMicrovmsClient,
 *     RunMicrovmCommand,
 *     CreateMicrovmAuthTokenCommand,
 *     SuspendMicrovmCommand,
 *     ResumeMicrovmCommand,
 *     TerminateMicrovmCommand,
 *   } from '@aws-sdk/client-lambda-microvms';
 *   import { startLambdaMicroVM } from '@/tools/lambda';
 *
 *   const client = new LambdaMicrovmsClient({ region: process.env.AWS_REGION });
 *   const session = await startLambdaMicroVM({
 *     run: async () => {
 *       const r = await client.send(new RunMicrovmCommand({
 *         imageIdentifier: process.env.MICROVM_IMAGE_ARN!,
 *         idlePolicy: { autoResumeEnabled: true, maxIdleDurationSeconds: 900, suspendedDurationSeconds: 300 },
 *       }));
 *       return { microvmId: r.microvmId!, endpoint: r.endpoint! };
 *     },
 *     createAuthToken: async (id) => {
 *       const t = await client.send(new CreateMicrovmAuthTokenCommand({
 *         microvmIdentifier: id, expirationInMinutes: 30, allowedPorts: [{ allPorts: {} }],
 *       }));
 *       return t.authToken!['X-aws-proxy-auth'];
 *     },
 *     suspend: async (id) => { await client.send(new SuspendMicrovmCommand({ microvmIdentifier: id })); },
 *     resume:  async (id) => { await client.send(new ResumeMicrovmCommand({ microvmIdentifier: id })); },
 *     terminate: async (id) => { await client.send(new TerminateMicrovmCommand({ microvmIdentifier: id })); },
 *   });
 *
 *   const lambda = { runtime: session.runtime, workspaceRoot: '/workspace' };
 *   // ...run the agent... then session.suspend() between turns, session.terminate() when done.
 * ---------------------------------------------------------------------------
 */

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
  process.exit(1);
});

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
