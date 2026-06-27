import type * as t from '@/types';
import { WorkspaceClientTimeoutError } from '@/tools/local/workspaceFS';

/** Default in-VM port Lambda routes MicroVM traffic to. */
export const DEFAULT_MICROVM_PORT = 8080;
const DEFAULT_TIMEOUT_MS = 60000;

/**
 * Reference HTTP contract for the in-VM agent. Lambda MicroVMs do not define an
 * exec/file API — the app inside the VM is yours — so the engine speaks this
 * small JSON protocol over the MicroVM endpoint. Implement it once in your
 * MicroVM image (any language) and every coding tool works.
 *
 *   POST {base}/exec         { command, timeoutMs?, cwd?, env? } -> { stdout, stderr, exitCode }
 *   POST {base}/files/read   { path }                            -> 200 { contentBase64 } | 404
 *   POST {base}/files/write  { path, contentBase64 }             -> 200
 *   POST {base}/files/list   { path }                            -> 200 { entries: [{ name, type, size? }] }
 *   POST {base}/files/mkdir  { path }                            -> 200
 *   POST {base}/files/remove { path }                            -> 200
 *
 * Every request carries the `X-aws-proxy-auth` token and `X-aws-proxy-port`
 * header (SPEC.md §6 — this is the Tier-2 data-plane seam for a remote VM).
 */
export const LAMBDA_MICROVM_AGENT_ROUTES = {
  exec: '/exec',
  read: '/files/read',
  write: '/files/write',
  list: '/files/list',
  mkdir: '/files/mkdir',
  remove: '/files/remove',
} as const;

type FetchResponseLike = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
};

type FetchInitLike = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

export type FetchLike = (
  url: string,
  init?: FetchInitLike
) => Promise<FetchResponseLike>;

export type CreateLambdaMicroVMHttpRuntimeOptions = {
  /**
   * MicroVM endpoint from `RunMicrovm` (e.g.
   * `mvm-xxxx.lambda-microvm.us-east-1.on.aws`). A bare host is upgraded to
   * `https://`; a full `http(s)://…` URL is used verbatim (handy for local
   * agents / tests).
   */
  endpoint: string;
  /** JWE token from `CreateMicrovmAuthToken` (`authToken['X-aws-proxy-auth']`). */
  token: string;
  /** Target in-VM port. Defaults to 8080. */
  port?: number;
  /** Path the in-VM agent is mounted at. Defaults to `''` (root). */
  agentBasePath?: string;
  /** Default per-request timeout, in milliseconds. */
  timeoutMs?: number;
  /** Override the fetch implementation (defaults to global `fetch`). */
  fetchImpl?: FetchLike;
};

function baseUrlFor(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  if (/^https?:\/\//.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/**
 * Reference data-plane client for a running MicroVM — turns the in-VM agent
 * HTTP protocol into a {@link t.LambdaMicroVMRuntime}. A stalled request (a
 * suspended VM that never auto-resumes, a cold endpoint) surfaces as
 * `WorkspaceClientTimeoutError`, never as "file not found" (SPEC.md §6.1).
 */
export function createLambdaMicroVMHttpRuntime(
  options: CreateLambdaMicroVMHttpRuntimeOptions
): t.LambdaMicroVMRuntime {
  const base = `${baseUrlFor(options.endpoint)}${options.agentBasePath ?? ''}`;
  const port = options.port ?? DEFAULT_MICROVM_PORT;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch: FetchLike =
    options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);

  async function send(
    route: string,
    body: Record<string, unknown>,
    timeoutMs: number
  ): Promise<FetchResponseLike> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${base}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-aws-proxy-auth': options.token,
          'X-aws-proxy-port': String(port),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new WorkspaceClientTimeoutError(
          `lambda microvm ${route} exceeded ${timeoutMs}ms (MicroVM did not return)`
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function expectJson(response: FetchResponseLike): Promise<unknown> {
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `lambda microvm agent returned ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ''}`
      );
    }
    return response.json();
  }

  const runtime: t.LambdaMicroVMRuntime = {
    exec: async (command, execOptions) => {
      const timeoutMs = execOptions?.timeoutMs ?? defaultTimeoutMs;
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.exec,
        {
          command,
          timeoutMs,
          cwd: execOptions?.cwd,
          env: execOptions?.env,
        },
        timeoutMs + 5000
      );
      const result = (await expectJson(
        response
      )) as Partial<t.LambdaMicroVMExecResult>;
      return {
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        exitCode: result.exitCode ?? 0,
      };
    },
    readFile: async (path) => {
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.read,
        { path },
        defaultTimeoutMs + 5000
      );
      if (response.status === 404) {
        const enoent = new Error(`No such file: ${path}`) as Error & {
          code?: string;
        };
        enoent.code = 'ENOENT';
        throw enoent;
      }
      const payload = (await expectJson(response)) as {
        contentBase64?: string;
      };
      return Buffer.from(payload.contentBase64 ?? '', 'base64');
    },
    writeFile: async (path, content) => {
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.write,
        { path, contentBase64: content.toString('base64') },
        defaultTimeoutMs + 5000
      );
      await expectJson(response);
    },
    listFiles: async (path) => {
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.list,
        { path },
        defaultTimeoutMs + 5000
      );
      const payload = (await expectJson(response)) as {
        entries?: t.LambdaMicroVMDirEntry[];
      };
      return payload.entries ?? [];
    },
    mkdir: async (path) => {
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.mkdir,
        { path },
        defaultTimeoutMs + 5000
      );
      await expectJson(response);
    },
    deleteFile: async (path) => {
      const response = await send(
        LAMBDA_MICROVM_AGENT_ROUTES.remove,
        { path },
        defaultTimeoutMs + 5000
      );
      await expectJson(response);
    },
  };

  return runtime;
}

export type LambdaMicroVMSession = {
  microvmId: string;
  endpoint: string;
  runtime: t.LambdaMicroVMRuntime;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  terminate(): Promise<void>;
};

export type StartLambdaMicroVMOptions = {
  /** Calls `RunMicrovm`; returns the new MicroVM id + endpoint. */
  run: () => Promise<{ microvmId: string; endpoint: string }>;
  /** Calls `CreateMicrovmAuthToken`; returns the `X-aws-proxy-auth` token. */
  createAuthToken: (microvmId: string) => Promise<string>;
  /** Optional: block until the MicroVM reaches `RUNNING` (poll `GetMicrovm`). */
  waitUntilRunning?: (microvmId: string) => Promise<void>;
  /** Optional `SuspendMicrovm`. */
  suspend?: (microvmId: string) => Promise<void>;
  /** Optional `ResumeMicrovm`. */
  resume?: (microvmId: string) => Promise<void>;
  /** Optional `TerminateMicrovm`. */
  terminate?: (microvmId: string) => Promise<void>;
  port?: number;
  agentBasePath?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
};

/**
 * Lifecycle convenience that wires the control plane (run → auth → wait) to the
 * data-plane runtime and exposes suspend/resume/terminate. The AWS SDK calls
 * are injected as thunks so this package needs no dependency on
 * `@aws-sdk/client-lambda-microvms`; see the engine docs for the few lines that
 * bridge `RunMicrovmCommand` / `CreateMicrovmAuthTokenCommand` / etc.
 */
export async function startLambdaMicroVM(
  options: StartLambdaMicroVMOptions
): Promise<LambdaMicroVMSession> {
  const { microvmId, endpoint } = await options.run();
  if (options.waitUntilRunning != null) {
    await options.waitUntilRunning(microvmId);
  }
  const token = await options.createAuthToken(microvmId);
  const runtime = createLambdaMicroVMHttpRuntime({
    endpoint,
    token,
    port: options.port,
    agentBasePath: options.agentBasePath,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  const noop = async (): Promise<void> => undefined;
  return {
    microvmId,
    endpoint,
    runtime,
    suspend: () => options.suspend?.(microvmId) ?? noop(),
    resume: () => options.resume?.(microvmId) ?? noop(),
    terminate: () => options.terminate?.(microvmId) ?? noop(),
  };
}
