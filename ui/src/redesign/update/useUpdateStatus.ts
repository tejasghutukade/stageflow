import { useCallback, useEffect, useState } from "react";
import { controlTokenReady, wasControlTokenRequired } from "../../api/controlToken";
import { getUpdateStatus } from "./updateApi";
import { updateApplyInProgress } from "./updatePanelModel";
import type { UpdateStatus } from "./updateTypes";
import { capabilityKnown, useHostInfo } from "../../hostInfo";

const POLL_IDLE_MS = 10 * 60 * 1000;
const POLL_APPLY_MS = 2_000;

export type UpdateStatusState = {
  status: UpdateStatus | null;
  loading: boolean;
  error: boolean;
  reload: (force?: boolean) => Promise<void>;
  setStatus: (next: UpdateStatus) => void;
};

export function useUpdateStatus(): UpdateStatusState {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const offered = capabilityKnown(useHostInfo(), "host_maintenance");

  const reload = useCallback(async () => {
    if (offered !== true || wasControlTokenRequired()) return;
    try {
      await controlTokenReady;
      if (wasControlTokenRequired()) return;
      const next = await getUpdateStatus();
      setStatus(next);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [offered]);

  useEffect(() => {
    void reload();
    const onFocus = () => {
      void reload();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  useEffect(() => {
    const ms = updateApplyInProgress(status) ? POLL_APPLY_MS : POLL_IDLE_MS;
    const interval = window.setInterval(() => {
      void reload();
    }, ms);
    return () => clearInterval(interval);
  }, [reload, status?.apply?.step, status?.apply?.updateId, status?.lastOutcome?.at]);

  return { status, loading, error, reload, setStatus };
}