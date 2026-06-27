import type * as t from '@/types';
import {
  aggregateInvokeStream,
  createBedrockAgentCoreRuntime,
  createBedrockCodingTools,
  createBedrockWorkspaceFS,
  executeBedrockBash,
  executeBedrockCode,
} from '../bedrock';
import {
  resolveLocalExecutionTools,
  resolveLocalToolsForBinding,
} from '../local/resolveLocalExecutionTools';

type InvokeCall = {
  name: t.BedrockCodeInterpreterToolName;
  args: t.BedrockCodeInterpreterArgs;
};

/**
 * Records every `invoke` and returns whatever the handler supplies — the
 * engine logic runs for real; only the external AgentCore transport is
 * faked (the one thing a unit test cannot control).
 */
function createRecordingRuntime(
  handler: (call: InvokeCall) => t.BedrockCodeInterpreterResult
): { runtime: t.BedrockCodeInterpreterRuntime; calls: InvokeCall[] } {
  const calls: InvokeCall[] = [];
  return {
    calls,
    runtime: {
      invoke: async (name, args) => {
        calls.push({ name, args });
        return handler({ name, args });
      },
    },
  };
}

function bedrockConfig(
  runtime: t.BedrockCodeInterpreterRuntime,
  overrides: Partial<t.BedrockCodeInterpreterExecutionConfig> = {}
): t.BedrockCodeInterpreterExecutionConfig {
  return { runtime, workspaceRoot: '/workspace', ...overrides };
}

describe('Bedrock AgentCore execution backend', () => {
  describe('WorkspaceFS seam', () => {
    it('writes via writeFiles using a workspace-relative path', async () => {
      const { runtime, calls } = createRecordingRuntime(() => ({}));
      const fs = createBedrockWorkspaceFS(bedrockConfig(runtime));

      await fs.writeFile('/workspace/dir/hello.txt', 'hi there');

      expect(calls).toHaveLength(1);
      expect(calls[0].name).toBe('writeFiles');
      expect(calls[0].args).toEqual({
        content: [{ path: 'dir/hello.txt', text: 'hi there' }],
      });
    });

    it('reads via readFiles and returns the content text', async () => {
      const { runtime, calls } = createRecordingRuntime(() => ({
        content: [{ type: 'text', text: 'file body' }],
      }));
      const fs = createBedrockWorkspaceFS(bedrockConfig(runtime));

      const body = await fs.readFile('/workspace/notes.txt', 'utf8');

      expect(body).toBe('file body');
      expect(calls[0]).toEqual({
        name: 'readFiles',
        args: { paths: ['notes.txt'] },
      });
    });

    it('throws ENOENT (not a timeout) when readFiles reports an error', async () => {
      const { runtime } = createRecordingRuntime(() => ({ isError: true }));
      const fs = createBedrockWorkspaceFS(bedrockConfig(runtime));

      await expect(
        fs.readFile('/workspace/missing.txt', 'utf8')
      ).rejects.toThrow(/readFiles failed/);
    });

    it('refuses paths outside the sandbox workspace', async () => {
      const { runtime } = createRecordingRuntime(() => ({}));
      const fs = createBedrockWorkspaceFS(bedrockConfig(runtime));

      await expect(fs.readFile('/etc/passwd', 'utf8')).rejects.toThrow(
        /outside the Bedrock sandbox workspace/
      );
    });

    it('lists a directory via listFiles, parsing entry names', async () => {
      const { runtime, calls } = createRecordingRuntime(() => ({
        content: [{ type: 'text', text: 'a.py\nsub/\nb.txt' }],
      }));
      const fs = createBedrockWorkspaceFS(bedrockConfig(runtime));

      const entries = await fs.readdir('/workspace');

      expect(calls[0].name).toBe('listFiles');
      expect(entries).toEqual(['a.py', 'sub', 'b.txt']);
    });
  });

  describe('code & bash execution', () => {
    it('routes python through AgentCore executeCode (stateful session)', async () => {
      const { runtime, calls } = createRecordingRuntime(() => ({
        structuredContent: { stdout: '55', stderr: '', exitCode: 0 },
      }));

      const result = await executeBedrockCode(
        { lang: 'py', code: 'print(55)' },
        bedrockConfig(runtime)
      );

      expect(result.stdout).toBe('55');
      expect(calls[0].name).toBe('executeCode');
      expect(calls[0].args).toEqual({
        language: 'python',
        code: 'print(55)',
        clearContext: false,
      });
    });

    it('stages non-native languages through writeFiles + executeCommand', async () => {
      const { runtime, calls } = createRecordingRuntime((call) =>
        call.name === 'executeCommand'
          ? { structuredContent: { stdout: 'ok', stderr: '', exitCode: 0 } }
          : {}
      );

      await executeBedrockCode(
        { lang: 'go', code: 'package main' },
        bedrockConfig(runtime)
      );

      const names = calls.map((call) => call.name);
      expect(names).toContain('writeFiles');
      expect(names).toContain('executeCommand');
      const run = calls.find(
        (call) =>
          call.name === 'executeCommand' &&
          (call.args as { command: string }).command.includes('go run')
      );
      expect(run).toBeDefined();
    });

    it('runs bash through executeCommand', async () => {
      const { runtime, calls } = createRecordingRuntime(() => ({
        structuredContent: { stdout: 'README.md', stderr: '', exitCode: 0 },
      }));

      const result = await executeBedrockBash('ls', bedrockConfig(runtime));

      expect(result.stdout).toBe('README.md');
      expect(calls[0].name).toBe('executeCommand');
      expect((calls[0].args as { command: string }).command).toContain('ls');
    });
  });

  describe('resolution pipeline (engine selection)', () => {
    it('binds the coding suite without programmatic tool calling', () => {
      const { runtime } = createRecordingRuntime(() => ({}));
      const tools = resolveLocalToolsForBinding({
        tools: [],
        toolExecution: {
          engine: 'bedrock-agentcore',
          bedrock: bedrockConfig(runtime),
        },
      }) as t.GenericTool[];

      const names = tools.map((tool) => tool.name);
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
      expect(names).not.toContain('run_tools_with_bash');
    });

    it('marks installed engine tools as direct (bypass event dispatch)', () => {
      const { runtime } = createRecordingRuntime(() => ({}));
      const { directToolNames } = resolveLocalExecutionTools({
        toolMap: new Map(),
        toolExecution: {
          engine: 'bedrock-agentcore',
          bedrock: bedrockConfig(runtime),
        },
      });

      expect(directToolNames.has('execute_code')).toBe(true);
      expect(directToolNames.has('read_file')).toBe(true);
      expect(directToolNames.has('run_tools_with_code')).toBe(false);
    });

    it('throws a clear error when the bedrock config block is missing', () => {
      expect(() =>
        resolveLocalToolsForBinding({
          tools: [],
          toolExecution: { engine: 'bedrock-agentcore' },
        })
      ).toThrow(/toolExecution.bedrock is required/);
    });

    it('honors a codingToolNames allowlist (bash-only surface)', () => {
      const { runtime } = createRecordingRuntime(() => ({}));
      const tools = createBedrockCodingTools(
        bedrockConfig(runtime, {
          codingToolNames: ['read_file', 'bash_tool'],
        })
      );
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'bash_tool',
        'read_file',
      ]);
    });
  });

  describe('createBedrockAgentCoreRuntime / aggregateInvokeStream', () => {
    it('drains the invoke event stream into one merged result', async () => {
      async function* stream(): AsyncGenerator<{
        result: t.BedrockCodeInterpreterResult;
      }> {
        yield { result: { content: [{ type: 'text', text: 'a' }] } };
        yield {
          result: {
            content: [{ type: 'text', text: 'b' }],
            structuredContent: { stdout: 'done', exitCode: 0 },
            sessionId: 's-1',
          },
        };
      }
      const merged = await aggregateInvokeStream({ stream: stream() });
      expect(merged.content).toHaveLength(2);
      expect(merged.structuredContent).toEqual({ stdout: 'done', exitCode: 0 });
      expect(merged.sessionId).toBe('s-1');
    });

    it('wraps a session-bound invoker as a runtime', async () => {
      const runtime = createBedrockAgentCoreRuntime(async (name) => ({
        result: { content: [{ type: 'text', text: `invoked:${name}` }] },
      }));
      const result = await runtime.invoke('listFiles', { directoryPath: '' });
      expect(result.content?.[0]?.text).toBe('invoked:listFiles');
    });
  });
});
