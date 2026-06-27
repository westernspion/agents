import { createServer } from 'http';
import type { Server } from 'http';
import type * as t from '@/types';
import {
  createLambdaMicroVMHttpRuntime,
  createLambdaMicroVMWorkspaceFS,
  createLambdaMicroVMCodingTools,
  executeLambdaBash,
  executeLambdaCode,
} from '../lambda';
import {
  resolveLocalExecutionTools,
  resolveLocalToolsForBinding,
} from '../local/resolveLocalExecutionTools';
import { isWorkspaceClientTimeoutError } from '../local/workspaceFS';

type ExecCall = { command: string; cwd?: string };

/**
 * In-memory in-VM agent: the engine logic runs for real; only the MicroVM
 * (the external transport target) is faked.
 */
function createFakeRuntime(overrides: Partial<t.LambdaMicroVMRuntime> = {}): {
  runtime: t.LambdaMicroVMRuntime;
  execCalls: ExecCall[];
} {
  const execCalls: ExecCall[] = [];
  const files = new Map<string, Buffer>();
  const runtime: t.LambdaMicroVMRuntime = {
    exec: async (command, options) => {
      execCalls.push({ command, cwd: options?.cwd });
      return { stdout: 'ran', stderr: '', exitCode: 0 };
    },
    readFile: async (path) => {
      const buf = files.get(path);
      if (buf == null) {
        const enoent = new Error('nope') as Error & { code?: string };
        enoent.code = 'ENOENT';
        throw enoent;
      }
      return buf;
    },
    writeFile: async (path, content) => {
      files.set(path, content);
    },
    listFiles: async () => [],
    mkdir: async () => undefined,
    deleteFile: async (path) => {
      files.delete(path);
    },
    ...overrides,
  };
  return { runtime, execCalls };
}

function lambdaConfig(
  runtime: t.LambdaMicroVMRuntime,
  overrides: Partial<t.LambdaMicroVMExecutionConfig> = {}
): t.LambdaMicroVMExecutionConfig {
  return { runtime, workspaceRoot: '/workspace', ...overrides };
}

describe('Lambda MicroVM execution backend', () => {
  describe('WorkspaceFS seam (absolute path clamping)', () => {
    it('round-trips write/read against the in-VM agent', async () => {
      const { runtime } = createFakeRuntime();
      const fs = createLambdaMicroVMWorkspaceFS(lambdaConfig(runtime));
      await fs.writeFile('/workspace/a/b.txt', 'payload');
      const body = await fs.readFile('/workspace/a/b.txt', 'utf8');
      expect(body).toBe('payload');
    });

    it('refuses paths outside the workspace', async () => {
      const { runtime } = createFakeRuntime();
      const fs = createLambdaMicroVMWorkspaceFS(lambdaConfig(runtime));
      await expect(fs.readFile('/etc/shadow', 'utf8')).rejects.toThrow(
        /outside the Lambda MicroVM workspace/
      );
    });

    it('lists a directory through the agent', async () => {
      const { runtime } = createFakeRuntime({
        listFiles: async () => [
          { name: 'app.py', type: 'file', size: 10 },
          { name: 'sub', type: 'directory' },
        ],
      });
      const fs = createLambdaMicroVMWorkspaceFS(lambdaConfig(runtime));
      expect(await fs.readdir('/workspace')).toEqual(['app.py', 'sub']);
    });
  });

  describe('code & bash execution', () => {
    it('runs bash through the agent exec primitive', async () => {
      const { runtime, execCalls } = createFakeRuntime({
        exec: async (command) => ({
          stdout: `out:${command.includes('ls')}`,
          stderr: '',
          exitCode: 0,
        }),
      });
      const result = await executeLambdaBash('ls', lambdaConfig(runtime));
      expect(result.stdout).toContain('true');
      expect(execCalls).toHaveLength(0); // overridden exec doesn't record
    });

    it('stages execute_code via mkdir + writeFile + exec', async () => {
      const seen: string[] = [];
      const { runtime } = createFakeRuntime({
        mkdir: async (p) => {
          seen.push(`mkdir:${p}`);
        },
        writeFile: async (p) => {
          seen.push(`write:${p}`);
        },
        exec: async (command) => {
          seen.push(`exec:${command}`);
          return { stdout: '42', stderr: '', exitCode: 0 };
        },
      });
      const result = await executeLambdaCode(
        { lang: 'py', code: 'print(42)' },
        lambdaConfig(runtime)
      );
      expect(result.stdout).toBe('42');
      expect(seen.some((s) => s.startsWith('mkdir:/workspace/.lc-exec/'))).toBe(
        true
      );
      expect(seen.some((s) => s.includes('main.py'))).toBe(true);
      expect(seen.some((s) => s.includes('python3'))).toBe(true);
    });
  });

  describe('resolution pipeline (engine selection)', () => {
    it('binds the coding suite without programmatic tool calling', () => {
      const { runtime } = createFakeRuntime();
      const tools = resolveLocalToolsForBinding({
        tools: [],
        toolExecution: {
          engine: 'lambda-microvm',
          lambda: lambdaConfig(runtime),
        },
      }) as t.GenericTool[];
      const names = tools.map((tl) => tl.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'read_file',
          'write_file',
          'edit_file',
          'grep_search',
          'glob_search',
          'list_directory',
          'compile_check',
          'bash_tool',
          'execute_code',
        ])
      );
      expect(names).not.toContain('run_tools_with_code');
    });

    it('marks installed engine tools as direct', () => {
      const { runtime } = createFakeRuntime();
      const { directToolNames } = resolveLocalExecutionTools({
        toolMap: new Map(),
        toolExecution: {
          engine: 'lambda-microvm',
          lambda: lambdaConfig(runtime),
        },
      });
      expect(directToolNames.has('execute_code')).toBe(true);
      expect(directToolNames.has('read_file')).toBe(true);
    });

    it('throws a clear error when the lambda config block is missing', () => {
      expect(() =>
        resolveLocalToolsForBinding({
          tools: [],
          toolExecution: { engine: 'lambda-microvm' },
        })
      ).toThrow(/toolExecution.lambda is required/);
    });

    it('honors a codingToolNames allowlist', () => {
      const { runtime } = createFakeRuntime();
      const tools = createLambdaMicroVMCodingTools(
        lambdaConfig(runtime, { codingToolNames: ['read_file', 'bash_tool'] })
      );
      expect(tools.map((tl) => tl.name).sort()).toEqual([
        'bash_tool',
        'read_file',
      ]);
    });
  });

  describe('HTTP-bridge runtime (data plane)', () => {
    let server: Server;
    let port: number;

    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.headers['x-aws-proxy-auth'] !== 'tok') {
          res.writeHead(401);
          res.end();
          return;
        }
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = raw ? JSON.parse(raw) : {};
          if (req.url === '/files/read' && body.path === '/workspace/missing') {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          if (req.url === '/exec') {
            res.end(
              JSON.stringify({
                stdout: `echo:${body.command}`,
                stderr: '',
                exitCode: 0,
              })
            );
            return;
          }
          if (req.url === '/files/read') {
            res.end(
              JSON.stringify({
                contentBase64: Buffer.from('hi').toString('base64'),
              })
            );
            return;
          }
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const address = server.address();
      port = typeof address === 'object' && address != null ? address.port : 0;
    });

    afterAll(() => {
      server.close();
    });

    it('sends the auth token and reaches the exec route', async () => {
      const runtime = createLambdaMicroVMHttpRuntime({
        endpoint: `http://127.0.0.1:${port}`,
        token: 'tok',
      });
      const result = await runtime.exec('whoami');
      expect(result.stdout).toBe('echo:whoami');
    });

    it('maps 404 to an ENOENT-coded error (not a timeout)', async () => {
      const runtime = createLambdaMicroVMHttpRuntime({
        endpoint: `http://127.0.0.1:${port}`,
        token: 'tok',
      });
      await expect(
        runtime.readFile('/workspace/missing')
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('surfaces a stalled request as WorkspaceClientTimeoutError', async () => {
      const stallServer = createServer(() => {
        /* never responds */
      });
      await new Promise<void>((r) => stallServer.listen(0, '127.0.0.1', r));
      const address = stallServer.address();
      const stallPort =
        typeof address === 'object' && address != null ? address.port : 0;
      const runtime = createLambdaMicroVMHttpRuntime({
        endpoint: `http://127.0.0.1:${stallPort}`,
        token: 'tok',
        timeoutMs: 50,
      });
      const error = await runtime.exec('sleep 999').catch((e: unknown) => e);
      expect(isWorkspaceClientTimeoutError(error)).toBe(true);
      stallServer.close();
    });
  });
});
