import type * as t from '@/types';
import {
  createLambdaMicroVMCodingToolBundle,
  createLambdaMicroVMCodingTools,
  createLambdaMicroVMExecutionTool,
  LAMBDA_MICROVM_CODING_TOOL_NAMES,
} from '@/tools/lambda';
import {
  createBedrockCodingToolBundle,
  createBedrockCodingTools,
  createBedrockExecutionTool,
  BEDROCK_CODING_TOOL_NAMES,
} from '@/tools/bedrock';
import {
  createLocalBashProgrammaticToolCallingTool,
  createLocalProgrammaticToolCallingTool,
} from './LocalProgrammaticToolCalling';
import {
  createCloudflareCodingToolBundle,
  createCloudflareCodingTools,
  createCloudflareExecutionTool,
} from '@/tools/cloudflare';
import {
  createLocalCodingToolBundle,
  createLocalCodingToolDefinitions,
  createLocalCodingTools,
} from './LocalCodingTools';
import {
  createLocalBashExecutionTool,
  createLocalCodeExecutionTool,
} from './LocalExecutionTools';
import {
  Constants,
  CODE_EXECUTION_TOOLS,
  LOCAL_CODING_BUNDLE_NAMES,
} from '@/common';

type ResolveLocalToolsResult = {
  toolMap: t.ToolMap;
  directToolNames: Set<string>;
  /**
   * Set when `local.fileCheckpointing === true` AND the auto-bind
   * coding suite is in use. ToolNode stashes this on the node and
   * exposes it via `getFileCheckpointer()` so the host can call
   * `rewind()` after a failed batch. Manual review (finding E)
   * flagged that the config flag was previously a no-op in the
   * Run/ToolNode auto-bind path — only direct
   * `createLocalCodingToolBundle()` callers could access the
   * checkpointer.
   */
  fileCheckpointer?: t.LocalFileCheckpointer;
};

function shouldUseLocalExecution(config?: t.ToolExecutionConfig): boolean {
  return config?.engine === 'local';
}

function shouldUseCloudflareSandboxExecution(
  config?: t.ToolExecutionConfig
): boolean {
  return config?.engine === 'cloudflare-sandbox';
}

function shouldUseBedrockExecution(config?: t.ToolExecutionConfig): boolean {
  return config?.engine === 'bedrock-agentcore';
}

function shouldUseLambdaMicroVMExecution(
  config?: t.ToolExecutionConfig
): boolean {
  return config?.engine === 'lambda-microvm';
}

function shouldIncludeCodingTools(config?: t.ToolExecutionConfig): boolean {
  return (
    (shouldUseLocalExecution(config) &&
      config?.local?.includeCodingTools !== false) ||
    (shouldUseCloudflareSandboxExecution(config) &&
      config?.cloudflare?.includeCodingTools !== false) ||
    (shouldUseBedrockExecution(config) &&
      config?.bedrock?.includeCodingTools !== false) ||
    (shouldUseLambdaMicroVMExecution(config) &&
      config?.lambda?.includeCodingTools !== false)
  );
}

function getCloudflareConfig(
  config?: t.ToolExecutionConfig
): t.CloudflareSandboxExecutionConfig {
  if (config?.cloudflare == null) {
    throw new Error(
      'toolExecution.cloudflare is required when engine is "cloudflare-sandbox".'
    );
  }
  return config.cloudflare;
}

function getBedrockConfig(
  config?: t.ToolExecutionConfig
): t.BedrockCodeInterpreterExecutionConfig {
  if (config?.bedrock == null) {
    throw new Error(
      'toolExecution.bedrock is required when engine is "bedrock-agentcore".'
    );
  }
  return config.bedrock;
}

function getLambdaMicroVMConfig(
  config?: t.ToolExecutionConfig
): t.LambdaMicroVMExecutionConfig {
  if (config?.lambda == null) {
    throw new Error(
      'toolExecution.lambda is required when engine is "lambda-microvm".'
    );
  }
  return config.lambda;
}

/**
 * Engine-agnostic factory set for the external-sandbox engines (Cloudflare,
 * Bedrock AgentCore). Both are Tier-2 backends that present the local
 * coding suite via the `WorkspaceFS` + `LocalSpawn` seams, so the binding,
 * execution, and registry resolution is identical once parameterized by
 * these hooks. Each method resolves its own engine config from
 * `toolExecution` so the per-engine config type stays encapsulated and the
 * adapters share one (non-generic) shape. See SPEC.md §8.
 */
type ExternalSandboxEngineAdapter = {
  includeCodingTools: (toolExecution?: t.ToolExecutionConfig) => boolean;
  selectedCodingToolNames: (
    toolExecution?: t.ToolExecutionConfig
  ) => Set<string>;
  fileCheckpointingEnabled: (toolExecution?: t.ToolExecutionConfig) => boolean;
  createCodingTools: (toolExecution?: t.ToolExecutionConfig) => t.GenericTool[];
  createCodingToolBundle: (
    toolExecution: t.ToolExecutionConfig | undefined,
    options: { checkpointer?: t.LocalFileCheckpointer }
  ) => { tools: t.GenericTool[]; checkpointer?: t.LocalFileCheckpointer };
  createExecutionTool: (
    name: string,
    toolExecution?: t.ToolExecutionConfig
  ) => t.GenericTool | undefined;
};

function makeExternalSandboxAdapter<C>(parts: {
  resolveConfig: (toolExecution?: t.ToolExecutionConfig) => C;
  includeCodingTools: (config: C) => boolean;
  selectedCodingToolNames: (config: C) => Set<string>;
  fileCheckpointingEnabled: (config: C) => boolean;
  createCodingTools: (config: C) => t.GenericTool[];
  createCodingToolBundle: (
    config: C,
    options: { checkpointer?: t.LocalFileCheckpointer }
  ) => { tools: t.GenericTool[]; checkpointer?: t.LocalFileCheckpointer };
  createExecutionTool: (name: string, config: C) => t.GenericTool | undefined;
}): ExternalSandboxEngineAdapter {
  return {
    includeCodingTools: (te) =>
      parts.includeCodingTools(parts.resolveConfig(te)),
    selectedCodingToolNames: (te) =>
      parts.selectedCodingToolNames(parts.resolveConfig(te)),
    fileCheckpointingEnabled: (te) =>
      parts.fileCheckpointingEnabled(parts.resolveConfig(te)),
    createCodingTools: (te) => parts.createCodingTools(parts.resolveConfig(te)),
    createCodingToolBundle: (te, options) =>
      parts.createCodingToolBundle(parts.resolveConfig(te), options),
    createExecutionTool: (name, te) =>
      parts.createExecutionTool(name, parts.resolveConfig(te)),
  };
}

const cloudflareAdapter =
  makeExternalSandboxAdapter<t.CloudflareSandboxExecutionConfig>({
    resolveConfig: getCloudflareConfig,
    includeCodingTools: (config) => config.includeCodingTools !== false,
    selectedCodingToolNames: (config) =>
      new Set(config.codingToolNames ?? LOCAL_CODING_BUNDLE_NAMES),
    fileCheckpointingEnabled: (config) => config.fileCheckpointing === true,
    createCodingTools: (config) => createCloudflareCodingTools(config),
    createCodingToolBundle: (config, options) =>
      createCloudflareCodingToolBundle(config, options),
    createExecutionTool: (name, config) =>
      createCloudflareExecutionTool(name, config),
  });

const bedrockAdapter =
  makeExternalSandboxAdapter<t.BedrockCodeInterpreterExecutionConfig>({
    resolveConfig: getBedrockConfig,
    includeCodingTools: (config) => config.includeCodingTools !== false,
    selectedCodingToolNames: (config) =>
      new Set(config.codingToolNames ?? BEDROCK_CODING_TOOL_NAMES),
    fileCheckpointingEnabled: (config) => config.fileCheckpointing === true,
    createCodingTools: (config) => createBedrockCodingTools(config),
    createCodingToolBundle: (config, options) =>
      createBedrockCodingToolBundle(config, options),
    createExecutionTool: (name, config) =>
      createBedrockExecutionTool(name, config),
  });

const lambdaMicroVMAdapter =
  makeExternalSandboxAdapter<t.LambdaMicroVMExecutionConfig>({
    resolveConfig: getLambdaMicroVMConfig,
    includeCodingTools: (config) => config.includeCodingTools !== false,
    selectedCodingToolNames: (config) =>
      new Set(config.codingToolNames ?? LAMBDA_MICROVM_CODING_TOOL_NAMES),
    fileCheckpointingEnabled: (config) => config.fileCheckpointing === true,
    createCodingTools: (config) => createLambdaMicroVMCodingTools(config),
    createCodingToolBundle: (config, options) =>
      createLambdaMicroVMCodingToolBundle(config, options),
    createExecutionTool: (name, config) =>
      createLambdaMicroVMExecutionTool(name, config),
  });

function externalSandboxAdapterFor(
  config?: t.ToolExecutionConfig
): ExternalSandboxEngineAdapter | undefined {
  if (shouldUseCloudflareSandboxExecution(config)) {
    return cloudflareAdapter;
  }
  if (shouldUseBedrockExecution(config)) {
    return bedrockAdapter;
  }
  if (shouldUseLambdaMicroVMExecution(config)) {
    return lambdaMicroVMAdapter;
  }
  return undefined;
}

function createLocalExecutionTool(
  name: string,
  config: t.LocalExecutionConfig
): t.GenericTool | undefined {
  switch (name) {
  case Constants.EXECUTE_CODE:
    return createLocalCodeExecutionTool(config);
  case Constants.BASH_TOOL:
    return createLocalBashExecutionTool({ config });
  case Constants.PROGRAMMATIC_TOOL_CALLING:
    return createLocalProgrammaticToolCallingTool(config);
  case Constants.BASH_PROGRAMMATIC_TOOL_CALLING:
    return createLocalBashProgrammaticToolCallingTool(config);
  default:
    return undefined;
  }
}

function filterCodingToolAllowlist(
  tools: t.GraphTools | undefined,
  selectedNames: Set<string>
): t.GraphTools | undefined {
  const existingTools = (tools as t.GenericTool[] | undefined) ?? [];
  if (existingTools.length === 0) {
    return tools;
  }
  return existingTools.filter((existingTool) => {
    if (!('name' in existingTool) || typeof existingTool.name !== 'string') {
      return true;
    }
    return (
      !LOCAL_CODING_BUNDLE_NAMES.includes(existingTool.name) ||
      selectedNames.has(existingTool.name)
    );
  });
}

function pruneCodingToolAllowlist(
  toolMap: t.ToolMap,
  selectedNames: Set<string>
): void {
  for (const name of LOCAL_CODING_BUNDLE_NAMES) {
    if (!selectedNames.has(name)) {
      toolMap.delete(name);
    }
  }
}

function mergeToolsByName(
  baseTools: t.GraphTools | undefined,
  localTools: t.GenericTool[]
): t.GraphTools {
  const orderedTools: t.GenericTool[] = [];
  const indexByName = new Map<string, number>();

  for (const tool of (baseTools as t.GenericTool[] | undefined) ?? []) {
    if ('name' in tool && typeof tool.name === 'string') {
      indexByName.set(tool.name, orderedTools.length);
    }
    orderedTools.push(tool);
  }

  for (const tool of localTools) {
    const existingIndex = indexByName.get(tool.name);
    if (existingIndex == null) {
      indexByName.set(tool.name, orderedTools.length);
      orderedTools.push(tool);
      continue;
    }
    orderedTools[existingIndex] = tool;
  }

  return orderedTools;
}

function resolveExternalSandboxBinding(
  adapter: ExternalSandboxEngineAdapter,
  toolExecution: t.ToolExecutionConfig | undefined,
  tools: t.GraphTools | undefined
): t.GraphTools | undefined {
  if (adapter.includeCodingTools(toolExecution)) {
    return mergeToolsByName(
      filterCodingToolAllowlist(
        tools,
        adapter.selectedCodingToolNames(toolExecution)
      ),
      adapter.createCodingTools(toolExecution)
    );
  }

  const replacements = ((tools as t.GenericTool[] | undefined) ?? [])
    .filter(
      (existingTool): existingTool is t.GenericTool & { name: string } =>
        'name' in existingTool &&
        typeof existingTool.name === 'string' &&
        CODE_EXECUTION_TOOLS.has(existingTool.name)
    )
    .map((existingTool) =>
      adapter.createExecutionTool(existingTool.name, toolExecution)
    )
    .filter((replacement): replacement is t.GenericTool => replacement != null);

  return replacements.length === 0
    ? tools
    : mergeToolsByName(tools, replacements);
}

function resolveExternalSandboxExecutionTools(
  adapter: ExternalSandboxEngineAdapter,
  toolExecution: t.ToolExecutionConfig | undefined,
  toolMap: t.ToolMap,
  hostCheckpointer?: t.LocalFileCheckpointer
): ResolveLocalToolsResult {
  const directToolNames = new Set<string>();
  let fileCheckpointer: t.LocalFileCheckpointer | undefined;
  const includeCodingTools = adapter.includeCodingTools(toolExecution);

  if (includeCodingTools) {
    pruneCodingToolAllowlist(
      toolMap,
      adapter.selectedCodingToolNames(toolExecution)
    );
    if (
      adapter.fileCheckpointingEnabled(toolExecution) ||
      hostCheckpointer != null
    ) {
      const bundle = adapter.createCodingToolBundle(toolExecution, {
        checkpointer: hostCheckpointer,
      });
      fileCheckpointer = bundle.checkpointer;
      for (const sandboxTool of bundle.tools) {
        toolMap.set(sandboxTool.name, sandboxTool);
        directToolNames.add(sandboxTool.name);
      }
    } else {
      for (const sandboxTool of adapter.createCodingTools(toolExecution)) {
        toolMap.set(sandboxTool.name, sandboxTool);
        directToolNames.add(sandboxTool.name);
      }
    }
  }

  // Only relevant when the host pre-bound a code-execution tool by name and
  // the coding suite is off; when the suite is on it already installed these.
  for (const name of CODE_EXECUTION_TOOLS) {
    if (includeCodingTools) continue;
    if (!toolMap.has(name)) continue;

    const sandboxTool = adapter.createExecutionTool(name, toolExecution);
    if (sandboxTool == null) {
      continue;
    }

    toolMap.set(name, sandboxTool);
    directToolNames.add(name);
  }

  return { toolMap, directToolNames, fileCheckpointer };
}

export function resolveLocalToolsForBinding(args: {
  tools?: t.GraphTools;
  toolExecution?: t.ToolExecutionConfig;
}): t.GraphTools | undefined {
  const externalAdapter = externalSandboxAdapterFor(args.toolExecution);
  if (externalAdapter != null) {
    return resolveExternalSandboxBinding(
      externalAdapter,
      args.toolExecution,
      args.tools
    );
  }

  if (!shouldUseLocalExecution(args.toolExecution)) {
    return args.tools;
  }

  const localConfig = args.toolExecution?.local ?? {};
  if (shouldIncludeCodingTools(args.toolExecution)) {
    return mergeToolsByName(args.tools, createLocalCodingTools(localConfig));
  }

  const replacements = ((args.tools as t.GenericTool[] | undefined) ?? [])
    .filter(
      (existingTool): existingTool is t.GenericTool & { name: string } =>
        'name' in existingTool &&
        typeof existingTool.name === 'string' &&
        CODE_EXECUTION_TOOLS.has(existingTool.name)
    )
    .map((existingTool) =>
      createLocalExecutionTool(existingTool.name, localConfig)
    )
    .filter((localTool): localTool is t.GenericTool => localTool != null);

  return replacements.length === 0
    ? args.tools
    : mergeToolsByName(args.tools, replacements);
}

export function resolveLocalToolRegistry(args: {
  toolRegistry?: t.LCToolRegistry;
  toolExecution?: t.ToolExecutionConfig;
}): t.LCToolRegistry | undefined {
  if (!shouldIncludeCodingTools(args.toolExecution)) {
    return args.toolRegistry;
  }

  const registry = new Map(args.toolRegistry ?? []);
  const externalAdapter = externalSandboxAdapterFor(args.toolExecution);
  const selectedNames = externalAdapter?.selectedCodingToolNames(
    args.toolExecution
  );
  for (const definition of createLocalCodingToolDefinitions()) {
    if (selectedNames != null && !selectedNames.has(definition.name)) {
      registry.delete(definition.name);
      continue;
    }
    registry.set(definition.name, definition);
  }
  return registry;
}

export function resolveLocalExecutionTools(args: {
  toolMap: t.ToolMap;
  toolExecution?: t.ToolExecutionConfig;
  /**
   * Caller-provided checkpointer that overrides the bundle's
   * auto-created one. The Graph layer threads a single per-Run
   * instance so every ToolNode it compiles shares one snapshot
   * store — without that, a multi-agent graph would each get a
   * private checkpointer and `Run.rewindFiles()` couldn't reach
   * any of them.
   */
  fileCheckpointer?: t.LocalFileCheckpointer;
}): ResolveLocalToolsResult {
  const directToolNames = new Set<string>();
  if (
    !shouldUseLocalExecution(args.toolExecution) &&
    !shouldUseCloudflareSandboxExecution(args.toolExecution) &&
    !shouldUseBedrockExecution(args.toolExecution) &&
    !shouldUseLambdaMicroVMExecution(args.toolExecution)
  ) {
    return {
      toolMap: args.toolMap,
      directToolNames,
    };
  }

  const toolMap = new Map(args.toolMap);

  const externalAdapter = externalSandboxAdapterFor(args.toolExecution);
  if (externalAdapter != null) {
    return resolveExternalSandboxExecutionTools(
      externalAdapter,
      args.toolExecution,
      toolMap,
      args.fileCheckpointer
    );
  }

  let fileCheckpointer: t.LocalFileCheckpointer | undefined;
  const localConfig = args.toolExecution?.local ?? {};

  if (shouldIncludeCodingTools(args.toolExecution)) {
    // Use the bundle factory when fileCheckpointing is on so we can
    // surface the checkpointer back to the caller — without this, the
    // execution-path tools each captured into a checkpointer that was
    // immediately discarded, making the public `fileCheckpointing`
    // config flag a silent no-op outside of direct
    // `createLocalCodingToolBundle()` use.
    if (
      localConfig.fileCheckpointing === true ||
      args.fileCheckpointer != null
    ) {
      const bundle = createLocalCodingToolBundle(localConfig, {
        checkpointer: args.fileCheckpointer,
      });
      fileCheckpointer = bundle.checkpointer;
      for (const localTool of bundle.tools) {
        toolMap.set(localTool.name, localTool);
        directToolNames.add(localTool.name);
      }
    } else {
      for (const localTool of createLocalCodingTools(localConfig)) {
        toolMap.set(localTool.name, localTool);
        directToolNames.add(localTool.name);
      }
    }
  }

  // When the coding-tool bundle was already installed above, it
  // already created `bash_tool` / `execute_code` / programmatic-tool
  // variants. Skip re-creating them here — the audit-of-audit (manual
  // finding #4) flagged that the original loop overwrote those bundle
  // instances with fresh ones via `createLocalExecutionTool`, wasting
  // work and (more importantly) replacing tools the bundle had
  // already wired up with shared state. The CODE_EXECUTION_TOOLS
  // loop is now only relevant when the host pre-bound a tool with
  // one of these names (the `toolMap.has(name)` branch) and coding
  // tools are off.
  const includeCodingTools = shouldIncludeCodingTools(args.toolExecution);
  for (const name of CODE_EXECUTION_TOOLS) {
    if (includeCodingTools) continue;
    if (!toolMap.has(name)) continue;

    const localTool = createLocalExecutionTool(name, localConfig);
    if (localTool == null) {
      continue;
    }

    toolMap.set(name, localTool);
    directToolNames.add(name);
  }

  return { toolMap, directToolNames, fileCheckpointer };
}
