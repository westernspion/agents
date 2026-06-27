import { tool } from '@langchain/core/tools';
import type { DynamicStructuredTool } from '@langchain/core/tools';
import type * as t from '@/types';
import {
  createLocalReadFileTool,
  createLocalWriteFileTool,
  createLocalEditFileTool,
  createLocalGrepSearchTool,
  createLocalGlobSearchTool,
  createLocalListDirectoryTool,
} from '@/tools/local/LocalCodingTools';
import {
  createLambdaMicroVMLocalExecutionConfig,
  createLambdaMicroVMWorkspaceFS,
  executeLambdaBash,
  executeLambdaCode,
  formatLambdaOutput,
  getLambdaWorkspaceRoot,
} from './LambdaMicroVMEngine';
import {
  BashExecutionToolName,
  BashExecutionToolSchema,
  BashToolOutputReferencesGuide,
} from '@/tools/BashExecutor';
import {
  CodeExecutionToolName,
  CodeExecutionToolSchema,
} from '@/tools/CodeExecutor';
import { createLocalFileCheckpointer } from '@/tools/local/FileCheckpointer';
import { createCompileCheckTool } from '@/tools/local/CompileCheckTool';
import { Constants } from '@/common';

/**
 * Default coding-tool surface for the Lambda MicroVM engine: the full local
 * parity suite minus programmatic tool calling (SPEC.md §10 — an engine MAY
 * omit PTC).
 */
export const LAMBDA_MICROVM_CODING_TOOL_NAMES: readonly string[] = [
  Constants.READ_FILE,
  Constants.WRITE_FILE,
  Constants.EDIT_FILE,
  Constants.GREP_SEARCH,
  Constants.GLOB_SEARCH,
  Constants.LIST_DIRECTORY,
  Constants.COMPILE_CHECK,
  Constants.BASH_TOOL,
  Constants.EXECUTE_CODE,
];

export const LambdaCodeExecutionToolDescription = `
Runs code inside the configured AWS Lambda MicroVM sandbox. The MicroVM is an isolated VM with full OS capabilities and the files/runtimes installed in its image.

Usage:
- Commands execute in the MicroVM workspace and may modify its files.
- Input code is already displayed to the user, so do not repeat it unless asked.
- Output is not displayed unless you print it explicitly.
`.trim();

export const LambdaBashExecutionToolDescription = `
Runs bash commands inside the configured AWS Lambda MicroVM sandbox.

Usage:
- Commands execute in the MicroVM workspace and may modify its files.
- Output is not displayed unless you print it explicitly.
- Prefer project-native commands and inspect files before changing them.
`.trim();

export function createLambdaCodeExecutionTool(
  config: t.LambdaMicroVMExecutionConfig
): DynamicStructuredTool {
  return tool(
    async (rawInput) => {
      const input = rawInput as { lang: string; code: string; args?: string[] };
      const cwd = getLambdaWorkspaceRoot(config);
      const result = await executeLambdaCode(input, config);
      return [
        formatLambdaOutput(result, cwd),
        {
          session_id: 'lambda-microvm',
          files: [],
        } satisfies t.CodeExecutionArtifact,
      ];
    },
    {
      name: CodeExecutionToolName,
      description: LambdaCodeExecutionToolDescription,
      schema: CodeExecutionToolSchema,
      responseFormat: Constants.CONTENT_AND_ARTIFACT,
    }
  );
}

export function createLambdaBashExecutionTool(options: {
  config: t.LambdaMicroVMExecutionConfig;
  enableToolOutputReferences?: boolean;
}): DynamicStructuredTool {
  const { config } = options;
  return tool(
    async (rawInput) => {
      const input = rawInput as { command: string; args?: string[] };
      const cwd = getLambdaWorkspaceRoot(config);
      const result = await executeLambdaBash(
        input.command,
        config,
        input.args ?? []
      );
      return [
        formatLambdaOutput(result, cwd),
        {
          session_id: 'lambda-microvm',
          files: [],
        } satisfies t.CodeExecutionArtifact,
      ];
    },
    {
      name: BashExecutionToolName,
      description:
        options.enableToolOutputReferences === true
          ? `${LambdaBashExecutionToolDescription}\n\n${BashToolOutputReferencesGuide}`
          : LambdaBashExecutionToolDescription,
      schema: BashExecutionToolSchema,
      responseFormat: Constants.CONTENT_AND_ARTIFACT,
    }
  );
}

export type LambdaMicroVMCodingToolBundle = {
  tools: DynamicStructuredTool[];
  checkpointer?: t.LocalFileCheckpointer;
};

function getSelectedCodingToolNames(
  config: t.LambdaMicroVMExecutionConfig
): Set<string> {
  return new Set(config.codingToolNames ?? LAMBDA_MICROVM_CODING_TOOL_NAMES);
}

export function createLambdaMicroVMCodingTools(
  config: t.LambdaMicroVMExecutionConfig,
  options: { checkpointer?: t.LocalFileCheckpointer } = {}
): DynamicStructuredTool[] {
  const localConfig = createLambdaMicroVMLocalExecutionConfig(config);
  const checkpointer =
    options.checkpointer ??
    (config.fileCheckpointing === true
      ? createLocalFileCheckpointer({
        fs: createLambdaMicroVMWorkspaceFS(config),
      })
      : undefined);
  const tools = [
    [Constants.READ_FILE, createLocalReadFileTool(localConfig)],
    [Constants.WRITE_FILE, createLocalWriteFileTool(localConfig, checkpointer)],
    [Constants.EDIT_FILE, createLocalEditFileTool(localConfig, checkpointer)],
    [Constants.GREP_SEARCH, createLocalGrepSearchTool(localConfig)],
    [Constants.GLOB_SEARCH, createLocalGlobSearchTool(localConfig)],
    [Constants.LIST_DIRECTORY, createLocalListDirectoryTool(localConfig)],
    [Constants.COMPILE_CHECK, createCompileCheckTool(localConfig)],
    [Constants.BASH_TOOL, createLambdaBashExecutionTool({ config })],
    [Constants.EXECUTE_CODE, createLambdaCodeExecutionTool(config)],
  ] satisfies Array<[string, DynamicStructuredTool]>;
  const selectedNames = getSelectedCodingToolNames(config);
  return tools
    .filter(([name]) => selectedNames.has(name))
    .map(([, selectedTool]) => selectedTool);
}

export function createLambdaMicroVMCodingToolBundle(
  config: t.LambdaMicroVMExecutionConfig,
  options: { checkpointer?: t.LocalFileCheckpointer } = {}
): LambdaMicroVMCodingToolBundle {
  const checkpointer =
    options.checkpointer ??
    (config.fileCheckpointing === true
      ? createLocalFileCheckpointer({
        fs: createLambdaMicroVMWorkspaceFS(config),
      })
      : undefined);
  return {
    tools: createLambdaMicroVMCodingTools(config, { checkpointer }),
    checkpointer,
  };
}

export function createLambdaMicroVMExecutionTool(
  name: string,
  config: t.LambdaMicroVMExecutionConfig
): t.GenericTool | undefined {
  switch (name) {
  case Constants.EXECUTE_CODE:
    return createLambdaCodeExecutionTool(config);
  case Constants.BASH_TOOL:
    return createLambdaBashExecutionTool({ config });
  default:
    return undefined;
  }
}
