import { PassThrough } from 'stream';
import { posix as path } from 'path';
import { EventEmitter } from 'events';
import type { WriteFileOptions, MakeDirectoryOptions, Stats } from 'fs';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import type { FileHandle } from 'fs/promises';
import type { WorkspaceFS, ReaddirEntry } from '@/tools/local/workspaceFS';
import type * as t from '@/types';
import {
  WorkspaceClientTimeoutError,
  isWorkspaceClientTimeoutError,
} from '@/tools/local/workspaceFS';
import {
  LOCAL_SPAWN_TIMEOUT_MS,
  validateBashCommand,
} from '@/tools/local/LocalExecutionEngine';

const DEFAULT_WORKSPACE_ROOT = '/workspace';
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_OUTPUT_CHARS = 200000;

/** Languages AgentCore's `executeCode` runs natively (stateful session). */
const NATIVE_EXECUTE_CODE_LANG: Record<string, string | undefined> = {
  py: 'python',
  python: 'python',
  js: 'javascript',
  javascript: 'javascript',
  ts: 'typescript',
  typescript: 'typescript',
};

type SpawnResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
};

type RuntimeCommand = {
  fileName: string;
  source: string;
  command: string;
};

type BedrockRuntimeContext = {
  runtime: t.BedrockCodeInterpreterRuntime;
  workspaceRoot: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
  maxOutputChars: number;
  shell: string;
};

const runtimeFactoryCache = new WeakMap<
  t.BedrockCodeInterpreterExecutionConfig,
  Promise<t.BedrockCodeInterpreterRuntime>
>();

function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const normalized = path.normalize(workspaceRoot);
  return normalized === '/' ? normalized : normalized.replace(/\/+$/, '');
}

export function getBedrockWorkspaceRoot(
  config?: t.BedrockCodeInterpreterExecutionConfig
): string {
  return normalizeWorkspaceRoot(
    config?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT
  );
}

export async function resolveBedrockRuntime(
  config: t.BedrockCodeInterpreterExecutionConfig
): Promise<t.BedrockCodeInterpreterRuntime> {
  const runtime = config.runtime;
  if (typeof runtime !== 'function') {
    return runtime;
  }
  let cached = runtimeFactoryCache.get(config);
  if (cached == null) {
    cached = Promise.resolve()
      .then(() => runtime())
      .catch((error: unknown) => {
        runtimeFactoryCache.delete(config);
        throw error;
      });
    runtimeFactoryCache.set(config, cached);
  }
  return cached;
}

async function getRuntimeContext(
  config: t.BedrockCodeInterpreterExecutionConfig
): Promise<BedrockRuntimeContext> {
  return {
    runtime: await resolveBedrockRuntime(config),
    workspaceRoot: getBedrockWorkspaceRoot(config),
    env: config.env,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputChars: config.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    shell: config.shell ?? 'bash',
  };
}

/**
 * Resolve a host-namespace path (`/workspace/foo/bar.py`) to the path
 * AgentCore expects — relative to the session workspace root (`foo/bar.py`;
 * `''` for the root itself). Throws on workspace escape (SPEC.md §6.1).
 */
function toSandboxRelativePath(
  filePath: string,
  workspaceRoot: string
): string {
  const raw = filePath === '' ? '.' : filePath;
  const root = normalizeWorkspaceRoot(workspaceRoot);
  const resolved = raw.startsWith('/')
    ? path.normalize(raw)
    : path.resolve(root, raw);
  if (root !== '/' && resolved !== root && !resolved.startsWith(`${root}/`)) {
    throw new Error(
      `Path is outside the Bedrock sandbox workspace: ${filePath}`
    );
  }
  const relative = path.relative(root, resolved);
  return relative === '' ? '' : relative;
}

function quote(value: string): string {
  if (value === '') {
    return '\'\'';
  }
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, '\'\\\'\'')}'`;
}

function envPrefix(env?: Record<string, string | undefined>): string {
  if (env == null) {
    return '';
  }
  const exports = Object.entries(env)
    .filter(([, value]) => value != null)
    .map(([key, value]) => `export ${key}=${quote(String(value))};`);
  return exports.length === 0 ? '' : `${exports.join(' ')} `;
}

/**
 * Run the command inside the workspace root, optionally chdir'ing to a
 * subdirectory when the caller asked for one.
 */
function withWorkspaceCwd(command: string, relativeCwd: string): string {
  if (relativeCwd === '' || relativeCwd === '.') {
    return command;
  }
  return `cd ${quote(relativeCwd)} && ${command}`;
}

function truncateOutput(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length <= maxChars) {
    return value;
  }
  const head = Math.max(Math.floor(maxChars / 2), 0);
  const tail = Math.max(maxChars - head, 0);
  return `${value.slice(0, head)}\n...[truncated ${value.length - maxChars} chars]...\n${value.slice(value.length - tail)}`;
}

/**
 * Bound a `runtime.invoke()` await with a client-side timeout so a stalled
 * AgentCore RPC can't outlast the run budget. Surfaces as
 * `WorkspaceClientTimeoutError` — DISTINCT from "not found" (SPEC.md §6.1).
 */
async function invokeWithTimeout(
  ctx: BedrockRuntimeContext,
  name: t.BedrockCodeInterpreterToolName,
  args: t.BedrockCodeInterpreterArgs,
  label: string
): Promise<t.BedrockCodeInterpreterResult> {
  const timeoutMs = ctx.timeoutMs + 5000;
  const invocation = ctx.runtime.invoke(name, args);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return invocation;
  }
  invocation.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invocation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new WorkspaceClientTimeoutError(
              `${label} exceeded ${timeoutMs}ms client-side timeout (AgentCore did not return)`
            )
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function textContent(result: t.BedrockCodeInterpreterResult): string {
  return (result.content ?? []).map((block) => block.text ?? '').join('');
}

function firstFileBuffer(result: t.BedrockCodeInterpreterResult): Buffer {
  const blocks = result.content ?? [];
  if (blocks.length === 0) {
    return Buffer.from(textContent(result), 'utf8');
  }
  const block = blocks[0];
  if (block.data != null) {
    return Buffer.from(block.data, 'base64');
  }
  return Buffer.from(block.text ?? textContent(result), 'utf8');
}

function toSpawnResult(
  result: t.BedrockCodeInterpreterResult,
  maxOutputChars: number
): SpawnResult {
  const structured = result.structuredContent;
  const stdout = structured?.stdout ?? textContent(result);
  const stderr = structured?.stderr ?? '';
  const exitCode = structured?.exitCode ?? (result.isError === true ? 1 : 0);
  return {
    stdout: truncateOutput(stdout, maxOutputChars),
    stderr: truncateOutput(stderr, maxOutputChars),
    exitCode,
    timedOut: false,
  };
}

function createStats(info: {
  size?: number;
  type: 'file' | 'directory';
}): Stats {
  const now = new Date();
  return {
    size: info.size ?? 0,
    isFile: () => info.type === 'file',
    isDirectory: () => info.type === 'directory',
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    dev: 0,
    ino: 0,
    mode: 0,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 0,
    blocks: 0,
    atimeMs: now.getTime(),
    mtimeMs: now.getTime(),
    ctimeMs: now.getTime(),
    birthtimeMs: now.getTime(),
    atime: now,
    mtime: now,
    ctime: now,
    birthtime: now,
  } as Stats;
}

/**
 * Parse the entry names out of a `listFiles` result. AgentCore returns the
 * listing as text content (one path/name per line); we stay tolerant of a
 * leading directory prefix and blank lines.
 */
function parseListing(
  result: t.BedrockCodeInterpreterResult,
  directory: string
): string[] {
  const prefix = directory === '' ? '' : `${directory}/`;
  return textContent(result)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) =>
      prefix !== '' && line.startsWith(prefix)
        ? line.slice(prefix.length)
        : line
    )
    .map((line) => line.replace(/\/$/, ''))
    .filter((line) => line !== '' && line !== '.' && line !== '..')
    .map((line) => (line.includes('/') ? line.split('/')[0] : line));
}

function createDirent(name: string, isDir: boolean): ReaddirEntry {
  return {
    name,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
  };
}

export function createBedrockWorkspaceFS(
  config: t.BedrockCodeInterpreterExecutionConfig
): WorkspaceFS {
  const workspaceRoot = getBedrockWorkspaceRoot(config);
  const rel = (filePath: string): string =>
    toSandboxRelativePath(filePath, workspaceRoot);

  const fs: WorkspaceFS = {
    readFile: (async (filePath: string, encoding?: 'utf8') => {
      const ctx = await getRuntimeContext(config);
      const result = await invokeWithTimeout(
        ctx,
        'readFiles',
        { paths: [rel(filePath)] },
        'bedrock readFiles'
      );
      if (result.isError === true) {
        const error = new Error(
          `AgentCore readFiles failed: ${filePath}`
        ) as Error & { code?: string };
        error.code = 'ENOENT';
        throw error;
      }
      const buffer = firstFileBuffer(result);
      return encoding != null ? buffer.toString(encoding) : buffer;
    }) as WorkspaceFS['readFile'],
    writeFile: async (
      filePath: string,
      content: string | Buffer,
      _options?: WriteFileOptions
    ) => {
      const ctx = await getRuntimeContext(config);
      const text =
        typeof content === 'string' ? content : content.toString('utf8');
      const result = await invokeWithTimeout(
        ctx,
        'writeFiles',
        { content: [{ path: rel(filePath), text }] },
        'bedrock writeFiles'
      );
      if (result.isError === true) {
        throw new Error(
          `AgentCore writeFiles failed: ${filePath}\n${textContent(result)}`
        );
      }
    },
    stat: async (filePath: string) => {
      const ctx = await getRuntimeContext(config);
      const relative = rel(filePath);
      if (relative === '') {
        return createStats({ type: 'directory' });
      }
      const fileResult = await invokeWithTimeout(
        ctx,
        'readFiles',
        { paths: [relative] },
        'bedrock readFiles (stat)'
      );
      if (fileResult.isError !== true) {
        return createStats({
          type: 'file',
          size: firstFileBuffer(fileResult).length,
        });
      }
      let listing: t.BedrockCodeInterpreterResult;
      try {
        listing = await invokeWithTimeout(
          ctx,
          'listFiles',
          { directoryPath: relative },
          'bedrock listFiles (stat)'
        );
      } catch (error) {
        if (isWorkspaceClientTimeoutError(error)) {
          throw error;
        }
        const enoent = new Error(`No such file: ${filePath}`) as Error & {
          code?: string;
        };
        enoent.code = 'ENOENT';
        throw enoent;
      }
      if (listing.isError === true) {
        const enoent = new Error(`No such file: ${filePath}`) as Error & {
          code?: string;
        };
        enoent.code = 'ENOENT';
        throw enoent;
      }
      return createStats({
        type: 'directory',
        size: parseListing(listing, relative).length,
      });
    },
    readdir: (async (filePath: string, options?: { withFileTypes: true }) => {
      const ctx = await getRuntimeContext(config);
      const relative = rel(filePath);
      const result = await invokeWithTimeout(
        ctx,
        'listFiles',
        { directoryPath: relative },
        'bedrock listFiles'
      );
      if (result.isError === true) {
        throw new Error(`AgentCore listFiles failed: ${filePath}`);
      }
      const names = parseListing(result, relative);
      if (options?.withFileTypes === true) {
        return names.map((name) => createDirent(name, false));
      }
      return names;
    }) as WorkspaceFS['readdir'],
    mkdir: async (filePath: string, _options?: MakeDirectoryOptions) => {
      const ctx = await getRuntimeContext(config);
      const result = await invokeWithTimeout(
        ctx,
        'executeCommand',
        { command: `mkdir -p ${quote(rel(filePath) || '.')}` },
        'bedrock mkdir'
      );
      if (result.isError === true) {
        throw new Error(`AgentCore mkdir failed: ${filePath}`);
      }
    },
    realpath: async (filePath: string) => {
      const relative = rel(filePath);
      return relative === '' ? workspaceRoot : `${workspaceRoot}/${relative}`;
    },
    unlink: async (filePath: string) => {
      const ctx = await getRuntimeContext(config);
      const result = await invokeWithTimeout(
        ctx,
        'removeFiles',
        { paths: [rel(filePath)] },
        'bedrock removeFiles'
      );
      if (result.isError === true) {
        throw new Error(`AgentCore removeFiles failed: ${filePath}`);
      }
    },
    open: async (filePath: string, _flags: 'r') => {
      const ctx = await getRuntimeContext(config);
      const result = await invokeWithTimeout(
        ctx,
        'readFiles',
        { paths: [rel(filePath)] },
        'bedrock readFiles (open)'
      );
      if (result.isError === true) {
        const error = new Error(
          `AgentCore readFiles failed: ${filePath}`
        ) as Error & { code?: string };
        error.code = 'ENOENT';
        throw error;
      }
      const buffer = firstFileBuffer(result);
      return {
        read: async (
          target: Buffer,
          offset: number,
          length: number,
          position: number
        ) => {
          const start = Math.max(position, 0);
          const slice = buffer.subarray(start, start + length);
          slice.copy(target, offset);
          return { bytesRead: slice.length, buffer: target };
        },
        close: async () => undefined,
      } as unknown as FileHandle;
    },
  };

  return fs;
}

function createBedrockSpawn(
  config: t.BedrockCodeInterpreterExecutionConfig
): t.LocalSpawn {
  return (command, args, options) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const state = { closed: false };
    const isClosed = (): boolean => state.closed;
    const closeOnce = (
      exitCode: number | null,
      signal: NodeJS.Signals | null
    ): void => {
      if (state.closed) {
        return;
      }
      state.closed = true;
      stdout.end();
      stderr.end();
      Object.assign(child, { exitCode, signalCode: signal });
      child.emit('close', exitCode, signal);
    };
    Object.assign(child, {
      stdout,
      stderr,
      stdin: new PassThrough(),
      stdio: [null, stdout, stderr],
      killed: false,
      exitCode: null,
      signalCode: null,
      pid: undefined,
      kill: (signal: NodeJS.Signals = 'SIGTERM') => {
        Object.assign(child, { killed: true, signalCode: signal });
        closeOnce(null, signal);
        return true;
      },
    });

    void (async (): Promise<void> => {
      const ctx = await getRuntimeContext(config);
      const rendered = [command, ...args].map(quote).join(' ');
      const relCwd =
        options.cwd == null
          ? ''
          : toSandboxRelativePath(options.cwd.toString(), ctx.workspaceRoot);
      const fullCommand = `${envPrefix(ctx.env)}${withWorkspaceCwd(rendered, relCwd)}`;
      const spawnTimeoutMs = (options as { [LOCAL_SPAWN_TIMEOUT_MS]?: number })[
        LOCAL_SPAWN_TIMEOUT_MS
      ];
      const timeoutMs =
        typeof spawnTimeoutMs === 'number' && Number.isFinite(spawnTimeoutMs)
          ? spawnTimeoutMs
          : ctx.timeoutMs;
      if (isClosed()) {
        return;
      }
      try {
        const result = await invokeWithTimeout(
          { ...ctx, timeoutMs },
          'executeCommand',
          { command: fullCommand },
          'bedrock executeCommand (spawn)'
        );
        if (isClosed()) {
          return;
        }
        const spawnResult = toSpawnResult(result, ctx.maxOutputChars);
        if (spawnResult.stdout) stdout.write(spawnResult.stdout);
        if (spawnResult.stderr) stderr.write(spawnResult.stderr);
        closeOnce(spawnResult.exitCode, null);
      } catch (error) {
        if (isClosed()) {
          return;
        }
        stderr.write((error as Error).message);
        closeOnce(1, null);
      }
    })();

    return child;
  };
}

export function createBedrockLocalExecutionConfig(
  config: t.BedrockCodeInterpreterExecutionConfig
): t.LocalExecutionConfig {
  const workspaceRoot = getBedrockWorkspaceRoot(config);
  return {
    cwd: workspaceRoot,
    workspace: { root: workspaceRoot },
    exec: {
      spawn: createBedrockSpawn(config),
      fs: createBedrockWorkspaceFS(config),
      sandboxed: true,
    },
    shell: config.shell ?? 'bash',
    timeoutMs: config.timeoutMs,
    maxOutputChars: config.maxOutputChars,
    env: config.env,
    includeCodingTools: config.includeCodingTools,
    compileCheck: config.compileCheck,
    readOnly: config.readOnly,
    allowDangerousCommands: config.allowDangerousCommands,
    bashAst: config.bashAst,
    fileCheckpointing: config.fileCheckpointing,
    maxReadBytes: config.maxReadBytes,
    attachReadAttachments: config.attachReadAttachments,
    maxAttachmentBytes: config.maxAttachmentBytes,
    postEditSyntaxCheck: config.postEditSyntaxCheck,
  };
}

export async function validateBedrockBashCommand(
  command: string,
  config: t.BedrockCodeInterpreterExecutionConfig
): Promise<void> {
  const localConfig = createBedrockLocalExecutionConfig(config);
  const validation = await validateBashCommand(command, localConfig);
  if (!validation.valid) {
    throw new Error(validation.errors.join('\n'));
  }
}

export async function executeBedrockBash(
  command: string,
  config: t.BedrockCodeInterpreterExecutionConfig,
  args: readonly string[] = []
): Promise<SpawnResult> {
  await validateBedrockBashCommand(command, config);
  const ctx = await getRuntimeContext(config);
  const shellCommand =
    args.length > 0
      ? `${ctx.shell} -lc ${quote(command)} -- ${args.map(quote).join(' ')}`
      : `${ctx.shell} -lc ${quote(command)}`;
  const result = await invokeWithTimeout(
    ctx,
    'executeCommand',
    { command: `${envPrefix(ctx.env)}${shellCommand}` },
    'bedrock executeCommand (bash)'
  );
  return toSpawnResult(result, ctx.maxOutputChars);
}

function runtimeForCode(
  lang: string,
  tempDir: string,
  code: string,
  args: string[] = [],
  shell = 'bash'
): RuntimeCommand {
  const fileFor = (name: string): string => path.join(tempDir, name);
  const argText = args.map(quote).join(' ');
  switch (lang) {
  case 'php':
    return {
      fileName: 'main.php',
      source: code,
      command: `php ${quote(fileFor('main.php'))} ${argText}`,
    };
  case 'go':
    return {
      fileName: 'main.go',
      source: code,
      command: `go run ${quote(fileFor('main.go'))} ${argText}`,
    };
  case 'rs':
    return {
      fileName: 'main.rs',
      source: code,
      command: `${shell} -lc ${quote(
        `rustc ${quote(fileFor('main.rs'))} -o ${quote(fileFor('main-rs'))} && ${quote(fileFor('main-rs'))} ${argText}`
      )}`,
    };
  case 'c':
    return {
      fileName: 'main.c',
      source: code,
      command: `${shell} -lc ${quote(
        `cc ${quote(fileFor('main.c'))} -o ${quote(fileFor('main-c'))} && ${quote(fileFor('main-c'))} ${argText}`
      )}`,
    };
  case 'cpp':
    return {
      fileName: 'main.cpp',
      source: code,
      command: `${shell} -lc ${quote(
        `c++ ${quote(fileFor('main.cpp'))} -o ${quote(fileFor('main-cpp'))} && ${quote(fileFor('main-cpp'))} ${argText}`
      )}`,
    };
  case 'java':
    return {
      fileName: 'Main.java',
      source: code,
      command: `${shell} -lc ${quote(
        `javac ${quote(fileFor('Main.java'))} && java -cp ${quote(tempDir)} Main ${argText}`
      )}`,
    };
  case 'r':
    return {
      fileName: 'main.R',
      source: code,
      command: `Rscript ${quote(fileFor('main.R'))} ${argText}`,
    };
  case 'd':
    return {
      fileName: 'main.d',
      source: code,
      command: `${shell} -lc ${quote(
        `dmd ${quote(fileFor('main.d'))} -of=${quote(fileFor('main-d'))} && ${quote(fileFor('main-d'))} ${argText}`
      )}`,
    };
  case 'f90':
    return {
      fileName: 'main.f90',
      source: code,
      command: `${shell} -lc ${quote(
        `gfortran ${quote(fileFor('main.f90'))} -o ${quote(fileFor('main-f90'))} && ${quote(fileFor('main-f90'))} ${argText}`
      )}`,
    };
  case 'py':
  case 'python':
    return {
      fileName: 'main.py',
      source: code,
      command: `python3 ${quote(fileFor('main.py'))} ${argText}`,
    };
  case 'js':
  case 'javascript':
    return {
      fileName: 'main.js',
      source: code,
      command: `node ${quote(fileFor('main.js'))} ${argText}`,
    };
  case 'ts':
  case 'typescript':
    return {
      fileName: 'main.ts',
      source: code,
      command: `npx --no-install tsx ${quote(fileFor('main.ts'))} ${argText}`,
    };
  default:
    throw new Error(`Unsupported Bedrock sandbox runtime: ${lang}`);
  }
}

export async function executeBedrockCode(
  input: { lang: string; code: string; args?: string[] },
  config: t.BedrockCodeInterpreterExecutionConfig
): Promise<SpawnResult> {
  if (input.lang === 'bash' || input.lang === 'sh') {
    return executeBedrockBash(input.code, config, input.args ?? []);
  }

  const ctx = await getRuntimeContext(config);
  const nativeLang = NATIVE_EXECUTE_CODE_LANG[input.lang];
  const hasArgs = (input.args?.length ?? 0) > 0;

  // py/js/ts run through AgentCore's first-class `executeCode` so the
  // session keeps state across calls — but only when no argv is needed
  // (executeCode takes no args; fall through to the file runner otherwise).
  if (nativeLang != null && !hasArgs) {
    const result = await invokeWithTimeout(
      ctx,
      'executeCode',
      { language: nativeLang, code: input.code, clearContext: false },
      'bedrock executeCode'
    );
    return toSpawnResult(result, ctx.maxOutputChars);
  }

  const id = globalThis.crypto.randomUUID();
  const tempDir = path.join('.lc-exec', id);
  const runtime = runtimeForCode(
    input.lang,
    tempDir,
    input.code,
    input.args,
    ctx.shell
  );
  try {
    const write = await invokeWithTimeout(
      ctx,
      'writeFiles',
      {
        content: [
          { path: path.join(tempDir, runtime.fileName), text: runtime.source },
        ],
      },
      'bedrock writeFiles (exec)'
    );
    if (write.isError === true) {
      throw new Error(`AgentCore writeFiles failed:\n${textContent(write)}`);
    }
    const result = await invokeWithTimeout(
      ctx,
      'executeCommand',
      { command: `${envPrefix(ctx.env)}${runtime.command}` },
      'bedrock executeCommand (exec)'
    );
    return toSpawnResult(result, ctx.maxOutputChars);
  } finally {
    await ctx.runtime
      .invoke('executeCommand', { command: `rm -rf ${quote(tempDir)}` })
      .catch(() => undefined);
  }
}

export function formatBedrockOutput(result: SpawnResult, cwd: string): string {
  let formatted = '';
  if (result.stdout !== '') {
    formatted += `stdout:\n${result.stdout}\n`;
  } else {
    formatted += 'stdout: Empty. Ensure you\'re writing output explicitly.\n';
  }
  if (result.stderr !== '') {
    formatted += `stderr:\n${result.stderr}\n`;
  }
  if (result.exitCode != null && result.exitCode !== 0) {
    formatted += `exit_code: ${result.exitCode}\n`;
  }
  if (result.timedOut) {
    formatted += 'timed_out: true\n';
  }
  formatted += `working_directory: ${cwd}`;
  return formatted.trim();
}
