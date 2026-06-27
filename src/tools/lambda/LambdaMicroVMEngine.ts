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

type LambdaRuntimeContext = {
  runtime: t.LambdaMicroVMRuntime;
  workspaceRoot: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
  maxOutputChars: number;
  shell: string;
};

const runtimeFactoryCache = new WeakMap<
  t.LambdaMicroVMExecutionConfig,
  Promise<t.LambdaMicroVMRuntime>
>();

function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const normalized = path.normalize(workspaceRoot);
  return normalized === '/' ? normalized : normalized.replace(/\/+$/, '');
}

export function getLambdaWorkspaceRoot(
  config?: t.LambdaMicroVMExecutionConfig
): string {
  return normalizeWorkspaceRoot(
    config?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT
  );
}

export async function resolveLambdaRuntime(
  config: t.LambdaMicroVMExecutionConfig
): Promise<t.LambdaMicroVMRuntime> {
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
  config: t.LambdaMicroVMExecutionConfig
): Promise<LambdaRuntimeContext> {
  return {
    runtime: await resolveLambdaRuntime(config),
    workspaceRoot: getLambdaWorkspaceRoot(config),
    env: config.env,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputChars: config.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    shell: config.shell ?? 'bash',
  };
}

/**
 * Clamp a path to the MicroVM workspace and return its absolute in-VM form.
 * Throws on workspace escape (SPEC.md §6.1).
 */
function toSandboxPath(filePath: string, workspaceRoot: string): string {
  const raw = filePath === '' ? '.' : filePath;
  const root = normalizeWorkspaceRoot(workspaceRoot);
  const resolved = raw.startsWith('/')
    ? path.normalize(raw)
    : path.resolve(root, raw);
  if (root === '/') {
    return resolved;
  }
  if (resolved === root || resolved.startsWith(`${root}/`)) {
    return resolved;
  }
  throw new Error(`Path is outside the Lambda MicroVM workspace: ${filePath}`);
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

function truncateOutput(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length <= maxChars) {
    return value;
  }
  const head = Math.max(Math.floor(maxChars / 2), 0);
  const tail = Math.max(maxChars - head, 0);
  return `${value.slice(0, head)}\n...[truncated ${value.length - maxChars} chars]...\n${value.slice(value.length - tail)}`;
}

/**
 * Bound an agent call with a client-side timeout so a stalled/suspended
 * MicroVM (or a slow auto-resume) can't outlast the run budget. Surfaces as
 * `WorkspaceClientTimeoutError` — DISTINCT from "not found" (SPEC.md §6.1).
 * The HTTP runtime may also enforce its own timeout; this is the backstop for
 * any runtime that doesn't.
 */
async function bound<T>(
  op: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return op;
  }
  op.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new WorkspaceClientTimeoutError(
              `${label} exceeded ${timeoutMs}ms client-side timeout (MicroVM did not return)`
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

function spawnResultOf(
  result: t.LambdaMicroVMExecResult,
  maxOutputChars: number
): SpawnResult {
  return {
    stdout: truncateOutput(result.stdout, maxOutputChars),
    stderr: truncateOutput(result.stderr, maxOutputChars),
    exitCode: result.exitCode,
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

function createDirent(entry: t.LambdaMicroVMDirEntry): ReaddirEntry {
  return {
    name: entry.name,
    isFile: () => entry.type === 'file',
    isDirectory: () => entry.type === 'directory',
    isSymbolicLink: () => entry.type === 'symlink',
  };
}

async function findChildInfo(
  runtime: t.LambdaMicroVMRuntime,
  filePath: string,
  timeoutMs: number
): Promise<t.LambdaMicroVMDirEntry | undefined> {
  const parent = path.dirname(filePath);
  const base = path.basename(filePath);
  const entries = await bound(
    runtime.listFiles(parent),
    timeoutMs,
    'lambda microvm listFiles'
  );
  return entries.find((entry) => entry.name === base);
}

export function createLambdaMicroVMWorkspaceFS(
  config: t.LambdaMicroVMExecutionConfig
): WorkspaceFS {
  const workspaceRoot = getLambdaWorkspaceRoot(config);
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fsTimeoutMs = timeoutMs + 5000;

  const fs: WorkspaceFS = {
    readFile: (async (filePath: string, encoding?: 'utf8') => {
      const runtime = await resolveLambdaRuntime(config);
      const resolved = toSandboxPath(filePath, workspaceRoot);
      const buffer = await bound(
        runtime.readFile(resolved),
        fsTimeoutMs,
        'lambda microvm readFile'
      );
      return encoding != null ? buffer.toString(encoding) : buffer;
    }) as WorkspaceFS['readFile'],
    writeFile: async (
      filePath: string,
      content: string | Buffer,
      _options?: WriteFileOptions
    ) => {
      const runtime = await resolveLambdaRuntime(config);
      const resolved = toSandboxPath(filePath, workspaceRoot);
      const buffer =
        typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      await bound(
        runtime.writeFile(resolved, buffer),
        fsTimeoutMs,
        'lambda microvm writeFile'
      );
    },
    stat: async (filePath: string) => {
      const runtime = await resolveLambdaRuntime(config);
      const resolved = toSandboxPath(filePath, workspaceRoot);
      if (resolved === workspaceRoot) {
        return createStats({ type: 'directory' });
      }
      const info = await findChildInfo(runtime, resolved, fsTimeoutMs);
      if (info != null) {
        return createStats({
          type: info.type === 'directory' ? 'directory' : 'file',
          size: info.size,
        });
      }
      try {
        const entries = await bound(
          runtime.listFiles(resolved),
          fsTimeoutMs,
          'lambda microvm listFiles'
        );
        return createStats({ type: 'directory', size: entries.length });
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
    },
    readdir: (async (filePath: string, options?: { withFileTypes: true }) => {
      const runtime = await resolveLambdaRuntime(config);
      const resolved = toSandboxPath(filePath, workspaceRoot);
      const entries = await bound(
        runtime.listFiles(resolved),
        fsTimeoutMs,
        'lambda microvm listFiles'
      );
      if (options?.withFileTypes === true) {
        return entries.map(createDirent);
      }
      return entries.map((entry) => entry.name);
    }) as WorkspaceFS['readdir'],
    mkdir: async (filePath: string, _options?: MakeDirectoryOptions) => {
      const runtime = await resolveLambdaRuntime(config);
      await bound(
        runtime.mkdir(toSandboxPath(filePath, workspaceRoot)),
        fsTimeoutMs,
        'lambda microvm mkdir'
      );
    },
    realpath: async (filePath: string) =>
      toSandboxPath(filePath, workspaceRoot),
    unlink: async (filePath: string) => {
      const runtime = await resolveLambdaRuntime(config);
      await bound(
        runtime.deleteFile(toSandboxPath(filePath, workspaceRoot)),
        fsTimeoutMs,
        'lambda microvm deleteFile'
      );
    },
    open: async (filePath: string, _flags: 'r') => {
      const runtime = await resolveLambdaRuntime(config);
      const resolved = toSandboxPath(filePath, workspaceRoot);
      const buffer = await bound(
        runtime.readFile(resolved),
        fsTimeoutMs,
        'lambda microvm readFile'
      );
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

function createLambdaSpawn(
  config: t.LambdaMicroVMExecutionConfig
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
      const rendered = `${envPrefix(ctx.env)}${[command, ...args].map(quote).join(' ')}`;
      const cwd =
        options.cwd == null
          ? ctx.workspaceRoot
          : toSandboxPath(options.cwd.toString(), ctx.workspaceRoot);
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
        const result = await bound(
          ctx.runtime.exec(rendered, { timeoutMs, cwd, env: ctx.env }),
          timeoutMs + 5000,
          'lambda microvm exec (spawn)'
        );
        if (isClosed()) {
          return;
        }
        const spawnResult = spawnResultOf(result, ctx.maxOutputChars);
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

export function createLambdaMicroVMLocalExecutionConfig(
  config: t.LambdaMicroVMExecutionConfig
): t.LocalExecutionConfig {
  const workspaceRoot = getLambdaWorkspaceRoot(config);
  return {
    cwd: workspaceRoot,
    workspace: { root: workspaceRoot },
    exec: {
      spawn: createLambdaSpawn(config),
      fs: createLambdaMicroVMWorkspaceFS(config),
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

export async function validateLambdaBashCommand(
  command: string,
  config: t.LambdaMicroVMExecutionConfig
): Promise<void> {
  const localConfig = createLambdaMicroVMLocalExecutionConfig(config);
  const validation = await validateBashCommand(command, localConfig);
  if (!validation.valid) {
    throw new Error(validation.errors.join('\n'));
  }
}

export async function executeLambdaBash(
  command: string,
  config: t.LambdaMicroVMExecutionConfig,
  args: readonly string[] = []
): Promise<SpawnResult> {
  await validateLambdaBashCommand(command, config);
  const ctx = await getRuntimeContext(config);
  const shellCommand =
    args.length > 0
      ? `${ctx.shell} -lc ${quote(command)} -- ${args.map(quote).join(' ')}`
      : `${ctx.shell} -lc ${quote(command)}`;
  const result = await bound(
    ctx.runtime.exec(`${envPrefix(ctx.env)}${shellCommand}`, {
      timeoutMs: ctx.timeoutMs,
      cwd: ctx.workspaceRoot,
      env: ctx.env,
    }),
    ctx.timeoutMs + 5000,
    'lambda microvm exec (bash)'
  );
  return spawnResultOf(result, ctx.maxOutputChars);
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
  case 'bash':
  case 'sh':
    return {
      fileName: 'main.sh',
      source: code,
      command: `${shell} -lc ${quote(code)} -- ${argText}`,
    };
  default:
    throw new Error(`Unsupported Lambda MicroVM runtime: ${lang}`);
  }
}

export async function executeLambdaCode(
  input: { lang: string; code: string; args?: string[] },
  config: t.LambdaMicroVMExecutionConfig
): Promise<SpawnResult> {
  if (input.lang === 'bash' || input.lang === 'sh') {
    return executeLambdaBash(input.code, config, input.args ?? []);
  }
  const ctx = await getRuntimeContext(config);
  const id = globalThis.crypto.randomUUID();
  const tempDir = path.join(ctx.workspaceRoot, '.lc-exec', id);
  const runtime = runtimeForCode(
    input.lang,
    tempDir,
    input.code,
    input.args,
    ctx.shell
  );
  try {
    await bound(
      ctx.runtime.mkdir(tempDir),
      ctx.timeoutMs + 5000,
      'lambda microvm mkdir (exec)'
    );
    await bound(
      ctx.runtime.writeFile(
        path.join(tempDir, runtime.fileName),
        Buffer.from(runtime.source, 'utf8')
      ),
      ctx.timeoutMs + 5000,
      'lambda microvm writeFile (exec)'
    );
    const result = await bound(
      ctx.runtime.exec(`${envPrefix(ctx.env)}${runtime.command}`, {
        timeoutMs: ctx.timeoutMs,
        cwd: ctx.workspaceRoot,
        env: ctx.env,
      }),
      ctx.timeoutMs + 5000,
      'lambda microvm exec (code)'
    );
    return spawnResultOf(result, ctx.maxOutputChars);
  } finally {
    await ctx.runtime
      .exec(`rm -rf ${quote(tempDir)}`, { timeoutMs: 10000 })
      .catch(() => undefined);
  }
}

export function formatLambdaOutput(result: SpawnResult, cwd: string): string {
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
