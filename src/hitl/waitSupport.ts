export const WAIT_WITHOUT_WORKER_DISPATCH =
  "stage entered wait without worker dispatch";

export const NO_HITL_CONTROLLER_REASON =
  "stage requested wait but no HITL controller is configured";

export const SKIP_GATES_WAIT_REASON = "skip-gates: stage requested wait";

const WAIT_UNSUPPORTED_PATTERN = /requested wait|no HITL controller/i;

export function isWaitUnsupportedReason(reason: string): boolean {
  return WAIT_UNSUPPORTED_PATTERN.test(reason);
}
