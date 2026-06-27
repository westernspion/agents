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
  createBedrockLocalExecutionConfig,
  createBedrockWorkspaceFS,
  executeBedrockBash,
  executeBedrockCode,
  formatBedrockOutput,
  getBedrockWorkspaceRoot,
} from './BedrockCodeInterpreterEngine';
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
 * Default coding-tool surface for the AgentCore engine: the full local
 * parity suite minus programmatic tool calling, which this engine does
 * not implement (SPEC.md §10 — an engine MAY omit PTC).
 */
export const BEDROCK_CODING_TOOL_NAMES: readonly string[] = [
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

export const BedrockCodeExecutionToolDescription = `
Runs code inside the configured Amazon Bedrock AgentCore Code Interpreter sandbox session. The sandbox can see files and installed runtimes available inside the AgentCore container.

Usage:
- Commands execute in the AgentCore workspace and may modify sandbox files.
- python/javascript/typescript run statefully across calls; other languages run from a staged file.
- Input code is already displayed to the user, so do not repeat it unless asked.
- Output is not displayed unless you print it explicitly.
`.trim();

export const BedrockBashExecutionToolDescription = `
Runs bash commands inside the configured Amazon Bedrock AgentCore Code Interpreter sandbox session.

Usage:
- Commands execute in the AgentCore workspace and may modify sandbox files.
- Output is not displayed unless you print it explicitly.
- Prefer project-native commands and inspect files before changing them.
`.trim();

export function createBedrockCodeExecutionTool(
  config: t.BedrockCodeInterpreterExecutionConfig
): DynamicStructuredTool {
  return tool(
    async (rawInput) => {
      const input = rawInput as { lang: string; code: string; args?: string[] };
      const cwd = getBedrockWorkspaceRoot(config);
      const result = await executeBedrockCode(input, config);
      return [
        formatBedrockOutput(result, cwd),
        {
          session_id: 'bedrock-agentcore',
          files: [],
        } satisfies t.CodeExecutionArtifact,
      ];
    },
    {
      name: CodeExecutionToolName,
      description: BedrockCodeExecutionToolDescription,
      schema: CodeExecutionToolSchema,
      responseFormat: Constants.CONTENT_AND_ARTIFACT,
    }
  );
}

export function createBedrockBashExecutionTool(options: {
  config: t.BedrockCodeInterpreterExecutionConfig;
  enableToolOutputReferences?: boolean;
}): DynamicStructuredTool {
  const { config } = options;
  return tool(
    async (rawInput) => {
      const input = rawInput as { command: string; args?: string[] };
      const cwd = getBedrockWorkspaceRoot(config);
      const result = await executeBedrockBash(
        input.command,
        config,
        input.args ?? []
      );
      return [
        formatBedrockOutput(result, cwd),
        {
          session_id: 'bedrock-agentcore',
          files: [],
        } satisfies t.CodeExecutionArtifact,
      ];
    },
    {
      name: BashExecutionToolName,
      description:
        options.enableToolOutputReferences === true
          ? `${BedrockBashExecutionToolDescription}\n\n${BashToolOutputReferencesGuide}`
          : BedrockBashExecutionToolDescription,
      schema: BashExecutionToolSchema,
      responseFormat: Constants.CONTENT_AND_ARTIFACT,
    }
  );
}

export type BedrockCodingToolBundle = {
  tools: DynamicStructuredTool[];
  checkpointer?: t.LocalFileCheckpointer;
};

function getSelectedCodingToolNames(
  config: t.BedrockCodeInterpreterExecutionConfig
): Set<string> {
  return new Set(config.codingToolNames ?? BEDROCK_CODING_TOOL_NAMES);
}

export function createBedrockCodingTools(
  config: t.BedrockCodeInterpreterExecutionConfig,
  options: { checkpointer?: t.LocalFileCheckpointer } = {}
): DynamicStructuredTool[] {
  const localConfig = createBedrockLocalExecutionConfig(config);
  const checkpointer =
    options.checkpointer ??
    (config.fileCheckpointing === true
      ? createLocalFileCheckpointer({ fs: createBedrockWorkspaceFS(config) })
      : undefined);
  const tools = [
    [Constants.READ_FILE, createLocalReadFileTool(localConfig)],
    [Constants.WRITE_FILE, createLocalWriteFileTool(localConfig, checkpointer)],
    [Constants.EDIT_FILE, createLocalEditFileTool(localConfig, checkpointer)],
    [Constants.GREP_SEARCH, createLocalGrepSearchTool(localConfig)],
    [Constants.GLOB_SEARCH, createLocalGlobSearchTool(localConfig)],
    [Constants.LIST_DIRECTORY, createLocalListDirectoryTool(localConfig)],
    [Constants.COMPILE_CHECK, createCompileCheckTool(localConfig)],
    [Constants.BASH_TOOL, createBedrockBashExecutionTool({ config })],
    [Constants.EXECUTE_CODE, createBedrockCodeExecutionTool(config)],
  ] satisfies Array<[string, DynamicStructuredTool]>;
  const selectedNames = getSelectedCodingToolNames(config);
  return tools
    .filter(([name]) => selectedNames.has(name))
    .map(([, selectedTool]) => selectedTool);
}

export function createBedrockCodingToolBundle(
  config: t.BedrockCodeInterpreterExecutionConfig,
  options: { checkpointer?: t.LocalFileCheckpointer } = {}
): BedrockCodingToolBundle {
  const checkpointer =
    options.checkpointer ??
    (config.fileCheckpointing === true
      ? createLocalFileCheckpointer({ fs: createBedrockWorkspaceFS(config) })
      : undefined);
  return {
    tools: createBedrockCodingTools(config, { checkpointer }),
    checkpointer,
  };
}

export function createBedrockExecutionTool(
  name: string,
  config: t.BedrockCodeInterpreterExecutionConfig
): t.GenericTool | undefined {
  switch (name) {
  case Constants.EXECUTE_CODE:
    return createBedrockCodeExecutionTool(config);
  case Constants.BASH_TOOL:
    return createBedrockBashExecutionTool({ config });
  default:
    return undefined;
  }
}
