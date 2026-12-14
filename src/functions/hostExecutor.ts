import { FunctionExecutor } from "./executor.js";
import type { FunctionRunnerLauncher } from "./runnerLauncher.js";
import type { FunctionCapabilityRequest, FunctionCapabilityResult } from "./protocol.js";
import type { FunctionStorePort } from "./storePort.js";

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

const runtimesByStore = new WeakMap<FunctionStorePort, HostFunctionRuntime>();

/** Makes `runtime` the executor every invoker built on `store` shares, so the Host has one concurrency cap. */
export function bindHostFunctionRuntime(store: FunctionStorePort, runtime: HostFunctionRuntime): void {
  runtimesByStore.set(store, runtime);
}

export function hostFunctionRuntimeFor(store: FunctionStorePort): HostFunctionRuntime | undefined {
  return runtimesByStore.get(store);
}
