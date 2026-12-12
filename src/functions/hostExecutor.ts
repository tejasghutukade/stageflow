import { FunctionExecutor } from "./executor.js";
import type { FunctionRunnerLauncher } from "./runnerLauncher.js";
import type { FunctionCapabilityRequest, FunctionCapabilityResult } from "./protocol.js";

export type HostFunctionCall = {
  answer(
    invocationId: string,
    request: FunctionCapabilityRequest,
    signal: AbortSignal,
  ): Promise<FunctionCapabilityResult>;
  sideEffect(invocationId: string, request: FunctionCapabilityRequest): boolean;
};

/** One function executor and the in-flight calls it can answer. A Host owns one; a CLI process owns another. */
export type HostFunctionRuntime = {
  readonly executor: FunctionExecutor;
  bind(invocationId: string, call: HostFunctionCall): void;
  unbind(invocationId: string): void;
};

export function createHostFunctionRuntime(launchRunner?: FunctionRunnerLauncher): HostFunctionRuntime {
  const owners = new Map<string, HostFunctionCall>();
  const executor = new FunctionExecutor({
    ...(launchRunner ? { launchRunner } : {}),
    onCapability: (invocationId, request, signal) => {
      const owner = owners.get(invocationId);
      if (!owner) {
        return Promise.resolve({
          type: "capability_result",
          requestId: request.requestId,
          ok: false,
          code: "exception",
          message: "function capability has no owner",
        });
      }
      return owner.answer(invocationId, request, signal);
    },
    sideEffect: (invocationId, request) => owners.get(invocationId)?.sideEffect(invocationId, request) ?? false,
  });
  return {
    executor,
    bind(invocationId, call) {
      owners.set(invocationId, call);
    },
    unbind(invocationId) {
      owners.delete(invocationId);
    },
  };
}

const runtimesByConnection = new WeakMap<object, HostFunctionRuntime>();

/** Makes `runtime` the executor every invoker built on `connection` shares, so the Host has one concurrency cap. */
export function bindHostFunctionRuntime(connection: object, runtime: HostFunctionRuntime): void {
  runtimesByConnection.set(connection, runtime);
}

export function hostFunctionRuntimeFor(connection: object): HostFunctionRuntime | undefined {
  return runtimesByConnection.get(connection);
}
