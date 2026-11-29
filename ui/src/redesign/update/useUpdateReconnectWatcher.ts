import { useEffect, useRef } from "react";
import { createUpdateReconnectWatcher, shouldWatchReconnect } from "./updateReconnectWatcher";
import { fetchLivez } from "./updateApi";
import type { UpdateStatus } from "./updateTypes";

export function useUpdateReconnectWatcher(status: UpdateStatus | null) {
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    if (!status?.apply || !shouldWatchReconnect(status)) return;
    const handle = createUpdateReconnectWatcher({
      poller: fetchLivez,
      reload: () => {
        sessionStorage.setItem("stageflow-update-success-version", status.apply!.toVersion);
        window.location.reload();
      },
      getStatus: () => statusRef.current,
      currentUiVersion: status.current,
      targetVersion: status.apply.toVersion,
    });
    return () => handle.stop();
  }, [status?.apply?.step, status?.apply?.updateId, status?.apply?.toVersion, status?.current]);
}