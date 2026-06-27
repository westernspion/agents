/**
 * src/scripts/bedrock_agentcore_engine.ts
 *
 * Demonstrates integrating a NEW code-execution engine — Amazon Bedrock
 * AgentCore Code Interpreter — against the contract in SPEC.md. It is a
 * Tier-2 engine: by supplying a `BedrockCodeInterpreterRuntime` (one
 * `invoke(name, args)` method that mirrors AgentCore's
 * `InvokeCodeInterpreter`) the engine inherits the entire local coding
 * suite through the `WorkspaceFS` + `LocalSpawn` seams.
 *
 * To keep the script runnable WITHOUT AWS credentials, it ships a faithful
 * in-memory AgentCore simulator that honors the documented tool names
 * (`executeCode`, `executeCommand`, `readFiles`, `writeFiles`, `listFiles`,
 * `removeFiles`) and result shape (`structuredContent.{stdout,stderr,
 * exitCode}`, `content[]`, `isError`). The block at the bottom shows the
 * exact swap to a live AgentCore session via `@aws-sdk/client-bedrock-agentcore`.
 *
 * Part 1 (always runs): a deterministic seam smoke test — drives the engine
 *   directly (no LLM) to prove read/write/list/exec bridge correctly.
 * Part 2 (RUN_AGENT=1): a full agent run that points an LLM at the engine.
 *
 * Run with: `npm run bedrock` (Part 1) or `RUN_AGENT=1 npm run bedrock`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { spawn } from 'child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from 'fs/promises';
import { HumanMessage } from '@langchain/core/messages';
import type * as t from '@/types';
import {
  createBedrockAgentCoreRuntime,
  createBedrockWorkspaceFS,
  createBedrockCodingTools,
  executeBedrockBash,
  executeBedrockCode,
  formatBedrockOutput,
  type BedrockAgentCoreInvoker,
} from '@/tools/bedrock';

const LOGICAL_ROOT = '/workspace';

/** Run a shell command in the simulator's physical workspace. */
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

const INTERPRETER_FOR: Record<string, { ext: string; run: string }> = {
  python: { ext: 'py', run: 'python3' },
  javascript: { ext: 'js', run: 'node' },
  typescript: { ext: 'ts', run: 'npx --no-install tsx' },
};

/**
 * In-memory stand-in for a live AgentCore Code Interpreter session. Maps the
 * documented tool calls onto a physical temp directory and returns
 * AgentCore-shaped results. NOTE: it runs code on the host — it stands in for
 * the integration wiring, not the AgentCore sandbox isolation.
 */
function createInMemoryAgentCoreInvoker(root: string): BedrockAgentCoreInvoker {
  const abs = (p: string): string => resolve(root, p);
  // eslint-disable-next-line @typescript-eslint/require-await
  async function* once(
    result: t.BedrockCodeInterpreterResult
  ): AsyncGenerator<{ result: t.BedrockCodeInterpreterResult }> {
    yield { result };
  }
  const ok = (
    result: t.BedrockCodeInterpreterResult
  ): { stream: AsyncIterable<{ result: t.BedrockCodeInterpreterResult }> } => ({
    stream: once(result),
  });

  return async (name, args) => {
    if (name === 'executeCode') {
      const { language, code } = args as { language: string; code: string };
      const spec = INTERPRETER_FOR[language];
      if (spec == null) {
        return ok({
          isError: true,
          content: [
            { type: 'text', text: `unsupported language: ${language}` },
          ],
        });
      }
      const file = abs(
        `.agentcore/${globalThis.crypto.randomUUID()}.${spec.ext}`
      );
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, code, 'utf8');
      const { stdout, stderr, exitCode } = await sh(
        `${spec.run} ${file}`,
        root
      );
      await unlink(file).catch(() => undefined);
      return ok({
        isError: exitCode !== 0,
        structuredContent: { stdout, stderr, exitCode },
      });
    }
    if (name === 'executeCommand' || name === 'startCommandExecution') {
      const { command } = args as { command: string };
      const { stdout, stderr, exitCode } = await sh(command, root);
      return ok({
        isError: exitCode !== 0,
        structuredContent: { stdout, stderr, exitCode },
      });
    }
    if (name === 'writeFiles') {
      const { content } = args as {
        content: Array<{ path: string; text: string }>;
      };
      for (const file of content) {
        await mkdir(dirname(abs(file.path)), { recursive: true });
        await writeFile(abs(file.path), file.text, 'utf8');
      }
      return ok({
        content: [{ type: 'text', text: `wrote ${content.length} file(s)` }],
      });
    }
    if (name === 'readFiles') {
      const { paths } = args as { paths: string[] };
      try {
        const blocks = await Promise.all(
          paths.map(async (p) => ({
            type: 'text',
            text: await readFile(abs(p), 'utf8'),
          }))
        );
        return ok({ content: blocks });
      } catch (error) {
        return ok({
          isError: true,
          content: [{ type: 'text', text: String(error) }],
        });
      }
    }
    if (name === 'listFiles') {
      const { directoryPath } = args as { directoryPath: string };
      try {
        const entries = await readdir(abs(directoryPath), {
          withFileTypes: true,
        });
        const text = entries
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .join('\n');
        return ok({ content: [{ type: 'text', text }] });
      } catch (error) {
        return ok({
          isError: true,
          content: [{ type: 'text', text: String(error) }],
        });
      }
    }
    if (name === 'removeFiles') {
      const { paths } = args as { paths: string[] };
      await Promise.all(
        paths.map((p) => unlink(abs(p)).catch(() => undefined))
      );
      return ok({
        content: [{ type: 'text', text: `removed ${paths.length} file(s)` }],
      });
    }
    return ok({
      isError: true,
      content: [{ type: 'text', text: `unsupported tool: ${name}` }],
    });
  };
}

async function seamSmokeTest(
  bedrock: t.BedrockCodeInterpreterExecutionConfig
): Promise<void> {
  console.log('\n====== PART 1: seam smoke test (no LLM) ======');
  const fs = createBedrockWorkspaceFS(bedrock);

  await fs.writeFile(
    `${LOGICAL_ROOT}/notes/hello.txt`,
    'Hello from AgentCore\n'
  );
  const readBack = await fs.readFile(`${LOGICAL_ROOT}/notes/hello.txt`, 'utf8');
  console.log(`write_file + read_file -> ${JSON.stringify(readBack)}`);

  const listing = await fs.readdir(LOGICAL_ROOT);
  console.log(`list_directory -> ${JSON.stringify(listing)}`);

  const pyResult = await executeBedrockCode(
    { lang: 'py', code: 'print(sum(range(11)))' },
    bedrock
  );
  console.log(
    `execute_code(py) ->\n${formatBedrockOutput(pyResult, LOGICAL_ROOT)}`
  );

  const bashResult = await executeBedrockBash(
    'cat notes/hello.txt | wc -l',
    bedrock
  );
  console.log(`bash_tool ->\n${formatBedrockOutput(bashResult, LOGICAL_ROOT)}`);

  const toolNames = createBedrockCodingTools(bedrock).map((tool) => tool.name);
  console.log(`coding suite exposed: ${toolNames.join(', ')}`);

  const expectations: Array<[string, boolean]> = [
    ['read-after-write', readBack.trim() === 'Hello from AgentCore'],
    ['execute_code prints 55', pyResult.stdout.includes('55')],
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
    '✅ seam smoke test passed — AgentCore bridges the Tier-2 contract'
  );
}

async function agentRun(
  bedrock: t.BedrockCodeInterpreterExecutionConfig
): Promise<void> {
  console.log('\n====== PART 2: agent run (RUN_AGENT=1) ======');
  const { getArgs } = await import('@/scripts/args');
  const { getLLMConfig } = await import('@/utils/llmConfig');
  const { Run } = await import('@/run');
  const { userName, provider } = await getArgs();

  const runConfig: t.RunConfig = {
    runId: 'bedrock-agentcore-1',
    graphConfig: {
      type: 'standard',
      llmConfig: getLLMConfig(provider),
      instructions:
        'You are a coding assistant whose tools run inside an Amazon Bedrock ' +
        'AgentCore Code Interpreter sandbox. Prefer the smallest tool that gets ' +
        `the job done. Address the user as ${userName}.`,
    },
    toolExecution: { engine: 'bedrock-agentcore', bedrock },
    returnContent: true,
    skipCleanup: true,
  };
  const run = await Run.create<t.IState>(runConfig);

  const userMessage = new HumanMessage(
    `Hi, I'm ${userName}. Using your sandbox tools: (1) write fib.py with a ` +
      'function fib(n); (2) run it with execute_code to print fib(10); ' +
      '(3) list the directory. Summarise what you did.'
  );
  const streamConfig = {
    configurable: { provider, thread_id: 'bedrock-agentcore-thread-1' },
    streamMode: 'values',
    version: 'v2' as const,
  };

  console.log('====== USER ======\n' + userMessage.content + '\n');
  await run.processStream({ messages: [userMessage] }, streamConfig);
  console.log('\n====== AGENT RUN COMPLETE ======');
}

async function main(): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), 'lc-bedrock-agentcore-'));
  console.log(`[bedrock_agentcore] simulator workspace: ${workspace}`);

  // The ONLY AWS-specific seam: an invoker bound to one session. Here it's the
  // in-memory simulator; the live wiring is shown below.
  const invoker = createInMemoryAgentCoreInvoker(workspace);
  const runtime = createBedrockAgentCoreRuntime(invoker);

  const bedrock: t.BedrockCodeInterpreterExecutionConfig = {
    runtime,
    workspaceRoot: LOGICAL_ROOT,
    timeoutMs: 30_000,
    bashAst: 'auto',
  };

  try {
    await seamSmokeTest(bedrock);
    if (process.env.RUN_AGENT === '1') {
      await agentRun(bedrock);
    } else {
      console.log(
        '\n(Set RUN_AGENT=1 to also drive an LLM through the engine.)'
      );
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

/*
 * ---------------------------------------------------------------------------
 * LIVE AgentCore wiring — swap the simulator for a real session:
 *
 *   import {
 *     BedrockAgentCoreClient,
 *     StartCodeInterpreterSessionCommand,
 *     InvokeCodeInterpreterCommand,
 *     StopCodeInterpreterSessionCommand,
 *   } from '@aws-sdk/client-bedrock-agentcore';
 *   import { DEFAULT_CODE_INTERPRETER_ID } from '@/tools/bedrock';
 *
 *   const client = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
 *   const { sessionId } = await client.send(
 *     new StartCodeInterpreterSessionCommand({
 *       codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *       name: 'librechat-session',
 *       sessionTimeoutSeconds: 900,
 *     })
 *   );
 *   const runtime = createBedrockAgentCoreRuntime((name, args) =>
 *     client.send(
 *       new InvokeCodeInterpreterCommand({
 *         codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *         sessionId,
 *         name,
 *         arguments: args,
 *       })
 *     )
 *   );
 *   // ...run the agent... then:
 *   await client.send(
 *     new StopCodeInterpreterSessionCommand({
 *       codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *       sessionId,
 *     })
 *   );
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
