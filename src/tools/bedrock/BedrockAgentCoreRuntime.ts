import type * as t from '@/types';

/** AgentCore's built-in Code Interpreter identifier. */
export const DEFAULT_CODE_INTERPRETER_ID = 'aws.codeinterpreter.v1';

/** One event in the `InvokeCodeInterpreter` response event stream. */
export type BedrockAgentCoreStreamEvent = {
  result?: t.BedrockCodeInterpreterResult;
};

/**
 * The subset of `InvokeCodeInterpreterCommandOutput` this engine consumes.
 * The AWS SDK returns an async-iterable `stream`; some bridges may instead
 * return an already-buffered `result`.
 */
export type BedrockAgentCoreInvokeOutput = {
  stream?: AsyncIterable<BedrockAgentCoreStreamEvent>;
  result?: t.BedrockCodeInterpreterResult;
};

/**
 * Transport seam: mirrors AgentCore's `code_client.invoke(name, arguments)`.
 * The host binds this to one live session (it owns
 * `StartCodeInterpreterSession` / `StopCodeInterpreterSession`).
 */
export type BedrockAgentCoreInvoker = (
  name: t.BedrockCodeInterpreterToolName,
  args: t.BedrockCodeInterpreterArgs
) => Promise<BedrockAgentCoreInvokeOutput>;

/**
 * Drain an `InvokeCodeInterpreter` response into a single aggregated result.
 * AgentCore streams partial events; we merge `structuredContent`, concatenate
 * `content` blocks, and take the last `isError` / `sessionId` seen.
 */
export async function aggregateInvokeStream(
  output: BedrockAgentCoreInvokeOutput
): Promise<t.BedrockCodeInterpreterResult> {
  if (output.result != null) {
    return output.result;
  }
  if (output.stream == null) {
    return {};
  }
  const merged: t.BedrockCodeInterpreterResult = {};
  for await (const event of output.stream) {
    const result = event.result;
    if (result == null) {
      continue;
    }
    if (result.isError != null) {
      merged.isError = result.isError;
    }
    if (result.sessionId != null) {
      merged.sessionId = result.sessionId;
    }
    if (result.structuredContent != null) {
      merged.structuredContent = {
        ...merged.structuredContent,
        ...result.structuredContent,
      };
    }
    if (result.content != null) {
      merged.content = [...(merged.content ?? []), ...result.content];
    }
  }
  return merged;
}

/**
 * Wrap a session-bound {@link BedrockAgentCoreInvoker} as a
 * {@link t.BedrockCodeInterpreterRuntime} the engine can drive. The invoker
 * is the only AWS-specific code; everything downstream is provider-agnostic.
 *
 * Bridge the real SDK in a few lines (no new dependency on this package):
 *
 * ```ts
 * import {
 *   BedrockAgentCoreClient,
 *   StartCodeInterpreterSessionCommand,
 *   InvokeCodeInterpreterCommand,
 *   StopCodeInterpreterSessionCommand,
 * } from '@aws-sdk/client-bedrock-agentcore';
 *
 * const client = new BedrockAgentCoreClient({ region: 'us-west-2' });
 * const { sessionId } = await client.send(
 *   new StartCodeInterpreterSessionCommand({
 *     codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *     name: 'librechat-session',
 *     sessionTimeoutSeconds: 900,
 *   })
 * );
 *
 * const runtime = createBedrockAgentCoreRuntime((name, args) =>
 *   client.send(
 *     new InvokeCodeInterpreterCommand({
 *       codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *       sessionId,
 *       name,
 *       arguments: args,
 *     })
 *   )
 * );
 *
 * // ... use `runtime` as toolExecution.bedrock.runtime ...
 *
 * await client.send(
 *   new StopCodeInterpreterSessionCommand({
 *     codeInterpreterIdentifier: DEFAULT_CODE_INTERPRETER_ID,
 *     sessionId,
 *   })
 * );
 * ```
 */
export function createBedrockAgentCoreRuntime(
  invoker: BedrockAgentCoreInvoker
): t.BedrockCodeInterpreterRuntime {
  return {
    invoke: async (name, args) =>
      aggregateInvokeStream(await invoker(name, args)),
  };
}
