import { sleepWithSignal } from "../effect/time.js";
import { getRequestOwner } from "../owner/context.js";
import type { ToolExecutor, ToolProcess, ToolProcessExit } from "../toolExecutor/types.js";
import {
  FUNCTION_JSON_BYTES_MAX,
  FUNCTION_KILL_GRACE_MS,
  FUNCTION_LOG_BYTES_MAX,
  FUNCTION_MAX_RUNNING,
  FUNCTION_MAX_WAITING,
  FUNCTION_MEMORY_BYTES_DEFAULT,
  FUNCTION_MEMORY_BYTES_MAX,
  FUNCTION_SOURCE_BYTES_MAX,
  FUNCTION_STACK_BYTES,
  FUNCTION_TIMEOUT_MS_DEFAULT,
  FUNCTION_TIMEOUT_MS_MAX,
  assertJsonObject,
  assertJsonValue,
  isCapabilityRequest,
  isChildResponse,
  jsonByteLength,
  readJsonLines,
  truncateUtf8,
  type FunctionCapabilityRequest,
  type FunctionCapabilityResult,
  type FunctionChildRequest,
  type FunctionChildResponse,
  type FunctionInvokeRequest,
  type FunctionInvokeResult,
} from "./protocol.js";
import { functionAwait } from "./functionEffect.js";
import {
  createFunctionRunnerLauncher,
  FunctionRuntimeUnavailableError,
  type FunctionRunnerLauncher,
} from "./runnerLauncher.js";

export type { FunctionInvokeRequest, FunctionInvokeResult } from "./protocol.js";

type PreparedInvoke = {
  invocationId: string;
  timeoutMs: number;
  request: FunctionChildRequest;
};

type Waiter = {
  id: string;
  start: () => void;
  cancel: () => void;
};

type RunningCall = {
  id: string;
  /** Unset while the runner is starting. */
  process?: ToolProcess;
  cancelled: boolean;
  hostKilled: boolean;
  externalWrite: boolean;
  effectPending: number;
  effectRisk: boolean;
  abort: AbortController;
  exited: Promise<void>;
};

export type FunctionCapabilityHandler = (
  invocationId: string,
  request: FunctionCapabilityRequest,
  signal: AbortSignal,
) => Promise<FunctionCapabilityResult>;

export type FunctionExecutorOptions = {
  /** Starts the runner for a call. Default: `createFunctionRunnerLauncher({ owner })`. */
  launchRunner?: FunctionRunnerLauncher;
  /** Owner of the default runner. Required when `launchRunner` is omitted. */
  owner?: import("../owner/ownerScope.js").OwnerScope;
  onCapability?: FunctionCapabilityHandler;
  sideEffect?: (invocationId: string, request: FunctionCapabilityRequest) => boolean;
};

export class FunctionExecutor {
  private readonly launchRunner: FunctionRunnerLauncher;
  private readonly onCapability: FunctionCapabilityHandler | undefined;
  private readonly sideEffect: FunctionExecutorOptions["sideEffect"];
  private active = 0;
  private readonly running = new Map<string, RunningCall>();
  private readonly waiting: Waiter[] = [];

  constructor(options: FunctionExecutorOptions = {}) {
    const boundOwner = options.owner;
    // One launcher per owner: a shared Host executor serves calls for every owner.
    const launchers = new Map<string, FunctionRunnerLauncher>();
    this.launchRunner = options.launchRunner ?? ((target) => {
      const owner = boundOwner ?? getRequestOwner();
      let launcher = launchers.get(owner.id);
      if (launcher === undefined) {
        launcher = createFunctionRunnerLauncher({ owner });
        launchers.set(owner.id, launcher);
      }
      return launcher(target);
    });
    this.onCapability = options.onCapability;
    this.sideEffect = options.sideEffect;
  }

  /**
   * Runs one call. `executor` is where the runner runs: a run's stage container or the Host. Omit it
   * for a call with no run, which runs on the Host.
   */
  invoke(input: FunctionInvokeRequest, executor?: ToolExecutor): Promise<FunctionInvokeResult> {
    const prepared = prepareInvoke(input);
    if (!prepared.ok) return Promise.resolve(prepared.result);
    if (this.running.has(input.invocationId) || this.waiting.some((entry) => entry.id === input.invocationId)) {
      return Promise.resolve(result("duplicate", "function invocation is already active"));
    }
    if (this.active >= FUNCTION_MAX_RUNNING) {
      if (this.waiting.length >= FUNCTION_MAX_WAITING) {
        return Promise.resolve(result("resource_limit", "function execution queue is full"));
      }
      return functionAwait(
        () =>
          new Promise((resolve) => {
            this.waiting.push({
              id: input.invocationId,
              start: () => {
                resolve(this.start(prepared.value, executor));
              },
              cancel: () => {
                resolve(result("cancelled", "function execution cancelled"));
              },
            });
          }),
      );
    }
    this.active += 1;
    return functionAwait(() => this.start(prepared.value, executor));
  }

  cancel(invocationId: string): Promise<void> {
    const index = this.waiting.findIndex((entry) => entry.id === invocationId);
    if (index >= 0) {
      const [entry] = this.waiting.splice(index, 1);
      entry?.cancel();
      return Promise.resolve();
    }
    const running = this.running.get(invocationId);
    if (!running) return Promise.resolve();
    running.cancelled = true;
    running.abort.abort();
    running.process?.kill();
    return functionAwait(() => running.exited);
  }

  private async start(prepared: PreparedInvoke, executor: ToolExecutor | undefined): Promise<FunctionInvokeResult> {
    let resolveExited: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    const running: RunningCall = {
      id: prepared.invocationId,
      cancelled: false,
      hostKilled: false,
      externalWrite: false,
      effectPending: 0,
      effectRisk: false,
      abort: new AbortController(),
      exited,
    };
    this.running.set(prepared.invocationId, running);
    const settle = (value: FunctionInvokeResult): FunctionInvokeResult => {
      this.running.delete(prepared.invocationId);
      resolveExited();
      this.release();
      return value;
    };
    const launched = await this.launch(running, executor, prepared.timeoutMs);
    if ("failure" in launched) return settle(launched.failure);
    const runner = launched.runner;
    running.process = runner;
    if (running.cancelled) {
      runner.kill();
      await runner.wait();
      return settle(result("cancelled", "function execution cancelled", runner.pid));
    }
    const request: FunctionChildRequest = {
      ...prepared.request,
      deadlineAt: Date.now() + prepared.timeoutMs,
    };
    return this.track(running, request, prepared.timeoutMs, settle);
  }

  /**
   * Starts the runner, which in a container first installs the bundle. A launch that outlasts the call's
   * time limit, or a cancel, settles the call; a runner that a late launch still returns is killed.
   */
  private async launch(
    running: RunningCall,
    executor: ToolExecutor | undefined,
    timeoutMs: number,
  ): Promise<{ runner: ToolProcess } | { failure: FunctionInvokeResult }> {
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    running.abort.signal.addEventListener("abort", onAbort, { once: true });
    const started = this.launchRunner(executor).then(
      (runner) => ({ runner }),
      (error: unknown) => ({ error }),
    );
    const deadline = sleepWithSignal(timeoutMs + FUNCTION_KILL_GRACE_MS, stop.signal).then(
      () => "deadline" as const,
      () => "stopped" as const,
    );
    const first = await Promise.race([started, deadline]);
    stop.abort();
    running.abort.signal.removeEventListener("abort", onAbort);
    if (first === "deadline" || first === "stopped") {
      void started.then((late) => {
        if ("runner" in late) late.runner.kill();
      });
      return {
        failure: running.cancelled
          ? result("cancelled", "function execution cancelled")
          : result("timeout", "the function runner did not start within the time limit"),
      };
    }
    if ("runner" in first) return first;
    const message = first.error instanceof Error ? first.error.message : String(first.error);
    return {
      failure: running.cancelled
        ? result("cancelled", "function execution cancelled")
        : result(first.error instanceof FunctionRuntimeUnavailableError ? "runtime_unavailable" : "exception", message),
    };
  }

  private track(
    running: RunningCall,
    request: FunctionChildRequest,
    timeoutMs: number,
    settle: (value: FunctionInvokeResult) => FunctionInvokeResult,
  ): Promise<FunctionInvokeResult> {
    const runner = running.process!;
    const pid = runner.pid;
    let stderr = "";
    let answered = false;
    runner.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= 4_096) return;
      stderr += chunk.toString();
    });

    return new Promise((resolve) => {
      let settled = false;
      const timer = new AbortController();
      void sleepWithSignal(timeoutMs + FUNCTION_KILL_GRACE_MS, timer.signal).then(
        () => {
          if (settled) return;
          running.hostKilled = true;
          running.abort.abort();
          runner.kill();
        },
        () => {},
      );

      const finish = (value: FunctionInvokeResult) => {
        if (settled) return;
        settled = true;
        timer.abort();
        runner.stdin.end();
        resolve(settle(value));
      };

      const receive = (message: unknown) => {
        answered = true;
        if (isCapabilityRequest(message)) {
          this.answerCapability(running, message);
          return;
        }
        if (!isChildResponse(message) || running.cancelled || running.hostKilled) return;
        if (running.externalWrite && !message.ok) {
          running.abort.abort();
          finish(result("uncertain_outcome", "function external outcome is uncertain", pid));
          return;
        }
        finish(fromChild(message, pid));
      };
      readJsonLines(runner.stdout, receive);

      void runner.wait().then((exit) => {
        if (running.cancelled || running.hostKilled) runner.kill();
        if (settled) return;
        if (running.externalWrite) {
          finish(result("uncertain_outcome", "function external outcome is uncertain", pid));
          return;
        }
        if (running.cancelled) {
          finish(result("cancelled", "function execution cancelled", pid));
          return;
        }
        if (runtimeMissing(exit, answered)) {
          finish(result("runtime_unavailable", runtimeMissingMessage(exit, stderr), pid));
          return;
        }
        if (exit.error) {
          finish(result("exception", exit.error.message, pid));
          return;
        }
        if (running.hostKilled || exit.signal) {
          finish(result("killed", exitReason(exit.exitCode, exit.signal), pid));
          return;
        }
        const detail = stderr.trim().slice(0, 500);
        finish(
          result(
            "exception",
            detail || (exit.exitCode === null ? "function runner exited" : `function runner exit ${exit.exitCode}`),
            pid,
          ),
        );
      });

      if (!writeLine(runner, request)) {
        running.abort.abort();
        runner.kill();
      }
    });
  }

  private answerCapability(running: RunningCall, request: FunctionCapabilityRequest): void {
    const invocationId = running.id;
    if (running.cancelled || running.hostKilled || running.abort.signal.aborted) return;
    const action = request.op === "http" && this.sideEffect?.(invocationId, request) === true;
    const effect = request.op === "write" || action;
    if (effect) {
      running.effectPending += 1;
      running.externalWrite = true;
    }
    const pending = this.onCapability
      ? functionAwait(() => this.onCapability!(invocationId, request, running.abort.signal))
      : Promise.resolve(deniedCapability(request.requestId));
    void pending.then(
      (value) => {
        if (effect) this.noteEffectSettled(running, request, action, value);
        this.sendCapability(running, value);
      },
      () => {
        if (effect) this.noteEffectFailed(running);
        this.sendCapability(running, deniedCapability(request.requestId));
      },
    );
  }

  private noteEffectSettled(
    running: RunningCall,
    request: FunctionCapabilityRequest,
    action: boolean,
    result: FunctionCapabilityResult,
  ): void {
    if (running.effectPending <= 0) return;
    running.effectPending -= 1;
    if (!preCommitRefusal(request, action, result)) running.effectRisk = true;
    if (running.effectPending === 0 && !running.effectRisk) running.externalWrite = false;
  }

  private noteEffectFailed(running: RunningCall): void {
    if (running.effectPending <= 0) return;
    running.effectPending -= 1;
    running.effectRisk = true;
  }

  private sendCapability(running: RunningCall, value: FunctionCapabilityResult): void {
    if (running.cancelled || running.hostKilled || running.abort.signal.aborted) return;
    if (running.process) writeLine(running.process, value);
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiting.shift();
    if (!next) return;
    this.active += 1;
    next.start();
  }
}

function prepareInvoke(
  input: FunctionInvokeRequest,
): { ok: true; value: PreparedInvoke } | { ok: false; result: FunctionInvokeResult } {
  if (typeof input.source !== "string") {
    return { ok: false, result: result("source_limit", "function source must be a string") };
  }
  if (Buffer.byteLength(input.source, "utf8") > FUNCTION_SOURCE_BYTES_MAX) {
    return { ok: false, result: result("source_limit", "function source exceeds 64 KiB") };
  }
  const context = assertJsonObject(input.context);
  if (!context.ok) return { ok: false, result: result("invalid_input", context.message) };
  if (jsonByteLength(context.value) > FUNCTION_JSON_BYTES_MAX) {
    return { ok: false, result: result("input_limit", "function input exceeds 256 KiB") };
  }
  const timeout = resolveTimeout(input.timeoutMs);
  if (!timeout.ok) return { ok: false, result: result("timeout", timeout.message) };
  const memory = resolveMemory(input.memoryLimitBytes);
  if (!memory.ok) return { ok: false, result: result("memory", memory.message) };
  const stack = resolveStack(input.stackSizeBytes);
  if (!stack.ok) return { ok: false, result: result("stack", stack.message) };
  return {
    ok: true,
    value: {
      invocationId: input.invocationId,
      timeoutMs: timeout.value,
      request: {
        type: "invoke",
        source: input.source,
        context: context.value,
        deadlineAt: 0,
        memoryLimitBytes: memory.value,
        stackSizeBytes: stack.value,
        forceInterrupt: input.forceInterrupt === true,
        leakHandle: input.leakHandle === true,
        wasm: input.wasm === "debug" ? "debug" : "release",
      },
    },
  };
}

function resolveTimeout(value: number | undefined): { ok: true; value: number } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: FUNCTION_TIMEOUT_MS_DEFAULT };
  if (!Number.isInteger(value) || value < 1 || value > FUNCTION_TIMEOUT_MS_MAX) {
    return { ok: false, message: `function timeout must be from 1 to ${FUNCTION_TIMEOUT_MS_MAX} ms` };
  }
  return { ok: true, value };
}

function resolveMemory(value: number | undefined): { ok: true; value: number } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: FUNCTION_MEMORY_BYTES_DEFAULT };
  if (!Number.isInteger(value) || value < 1 || value > FUNCTION_MEMORY_BYTES_MAX) {
    return {
      ok: false,
      message: `function memory limit must be from 1 byte to ${FUNCTION_MEMORY_BYTES_MAX} bytes`,
    };
  }
  return { ok: true, value };
}

function resolveStack(
  value: number | null | undefined,
): { ok: true; value: number | null } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: FUNCTION_STACK_BYTES };
  if (value === null) return { ok: true, value: null };
  if (!Number.isInteger(value) || value < 0 || value > FUNCTION_STACK_BYTES) {
    return { ok: false, message: "function stack limit must be 256 KiB or removed" };
  }
  return { ok: true, value };
}

function fromChild(message: FunctionChildResponse, pid: number | undefined): FunctionInvokeResult {
  const logs = truncateUtf8(message.logs, FUNCTION_LOG_BYTES_MAX);
  const base: FunctionInvokeResult = {
    ok: false,
    logs: logs.text,
    logsTruncated: message.logsTruncated === true || logs.truncated,
    ...(typeof message.code === "string" ? { code: message.code } : {}),
    ...(typeof message.message === "string" ? { message: message.message } : {}),
    ...(pid !== undefined ? { pid } : {}),
    disposed: message.disposed === true,
    ...(typeof message.wasmFile === "string" ? { wasmFile: message.wasmFile } : {}),
  };
  if (!message.ok) return base;
  const value = assertJsonValue(message.value);
  if (!value.ok || jsonByteLength(value.value) > FUNCTION_JSON_BYTES_MAX) {
    return {
      ...base,
      code: value.ok ? "output_limit" : "invalid_output",
      message: value.ok ? "function output exceeds 256 KiB" : value.message,
    };
  }
  return { ...base, ok: true, value: value.value };
}

function deniedCapability(requestId: string): FunctionCapabilityResult {
  return {
    type: "capability_result",
    requestId,
    ok: false,
    code: "permission_denied",
    message: "capability denied",
  };
}

function preCommitRefusal(
  request: FunctionCapabilityRequest,
  action: boolean,
  result: FunctionCapabilityResult,
): boolean {
  if (result.ok) return false;
  const code = result.code ?? "";
  if (code === "missing_binding" || code === "file_limit") return true;
  if (code === "permission_denied" && (request.op === "write" || (request.op === "http" && action))) return true;
  return false;
}

function result(code: string, message: string, pid?: number): FunctionInvokeResult {
  return {
    ok: false,
    code,
    message,
    logs: "",
    logsTruncated: false,
    ...(pid !== undefined ? { pid } : {}),
  };
}

function exitReason(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return `function process exited (${signal})`;
  if (code === null) return "function process exited";
  return `function process exit ${code}`;
}

function writeLine(runner: ToolProcess, message: object): boolean {
  try {
    runner.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** `node` is missing where the call runs: the Host could not start it, or the container shell could not find it. */
function runtimeMissing(exit: ToolProcessExit, answered: boolean): boolean {
  if (exit.error?.code === "ENOENT") return true;
  return !answered && exit.exitCode === 127;
}

function runtimeMissingMessage(exit: ToolProcessExit, stderr: string): string {
  const detail = (exit.error?.message ?? stderr).trim().slice(0, 300);
  return `node is not available where this function runs${detail ? ` (${detail})` : ""}`;
}
