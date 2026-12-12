import type { RouteFunctionPort, RouteSelection } from "../engine/engineLoop.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";
import { commitFunctionRoute, type FunctionRouteInvoker } from "./functionRoute.js";

/** Today's function-route invoker, judged by `judgeFunctionRoute` inside `commitFunctionRoute`. */
export function createEngineRouteFunctions(input: {
  store: RunStore;
  getDag: () => Promise<RunPipelineDagSnapshot>;
  projectRoot?: string;
  invoker?: FunctionRouteInvoker;
}): RouteFunctionPort {
  return {
    async select({ runId, stageInstanceId, attempt, envelope }): Promise<RouteSelection> {
      const execution = await input.store.getStageExecution(runId, stageInstanceId, attempt).catch(() => null);
      const stored = execution?.function_route;
      if (stored?.status === "selected") return { status: "selected", nextStageIds: stored.nextStageIds };
      if (stored?.status === "error") {
        return {
          status: "error",
          ...(stored.code !== undefined ? { code: stored.code } : {}),
          ...(stored.message !== undefined ? { message: stored.message } : {}),
        };
      }
      const dag = await input.getDag();
      const decision = await commitFunctionRoute({
        store: input.store,
        dag,
        runId,
        stageId: stageInstanceId,
        attempt,
        envelope,
        projectRoot: input.projectRoot,
        invoker: input.invoker,
      });
      if (decision === undefined) return { status: "error", code: "exception", message: "routing function is missing" };
      if (decision.status === "selected") return { status: "selected", nextStageIds: decision.nextStageIds };
      return {
        status: "error",
        ...(decision.code !== undefined ? { code: decision.code } : {}),
        ...(decision.message !== undefined ? { message: decision.message } : {}),
      };
    },
  };
}
