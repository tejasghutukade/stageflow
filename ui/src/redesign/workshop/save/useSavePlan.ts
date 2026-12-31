import { useCallback, useRef, useState } from "react";
import type { DraftPlanResult, PlanDraftPackageResult } from "../../../api/types";

/** The save dialog's plan. Its error is its own, so a later plan that works clears it. */
export function useSavePlan() {
  const [savePlan, setSavePlan] = useState<DraftPlanResult | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const latest = useRef(0);

  const runPlan = useCallback(async (plan: () => Promise<PlanDraftPackageResult>) => {
    const request = ++latest.current;
    setPlanLoading(true);
    const planned = await plan();
    if (latest.current !== request) return;
    setPlanLoading(false);
    if (!planned.ok) {
      setSavePlan(null);
      setPlanError(planned.error);
      return;
    }
    setPlanError(null);
    setSavePlan({
      pipelinePath: planned.pipelinePath,
      directory: planned.directory,
      files: planned.files,
      pipelineIdTaken: planned.pipelineIdTaken,
    });
  }, []);

  const resetPlan = useCallback(() => {
    setSavePlan(null);
    setPlanError(null);
  }, []);

  return { savePlan, planLoading, planError, runPlan, resetPlan };
}
