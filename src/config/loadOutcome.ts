import type { ValidationFindingCode } from "./validateCatalog.js";

export type TaskLoadCode =
  | "task.invalid_shape"
  | "task.load_error"
  | "task.binding_conflict"
  | "task.repository_ref_required"
  | "task.ref_without_repository"
  | "task.repository_invalid";

export type TriggerLoadCode =
  | "trigger.invalid_shape"
  | "trigger.load_error"
  | "trigger.revision_conflict"
  | "trigger.unknown_pipeline"
  | "trigger.unknown_task";

type LoadIssueLocation = {
  line?: number;
  column?: number;
};

export type LoadIssue =
  | ({
      code: ValidationFindingCode;
      message: string;
      category: "pipeline";
      pipelineId?: string;
      stageId?: string;
    } & LoadIssueLocation)
  | ({
      code: ValidationFindingCode;
      message: string;
      category: "stage";
      stageId?: string;
    } & LoadIssueLocation)
  | ({
      code: TaskLoadCode;
      message: string;
      category: "task";
      taskId?: string;
    } & LoadIssueLocation)
  | ({
      code: TriggerLoadCode;
      message: string;
      category: "trigger";
      triggerId?: string;
    } & LoadIssueLocation)
  | ({
      code: string;
      message: string;
      category: "eval";
      severity?: "error" | "warning";
    } & LoadIssueLocation)
  | ({
      code: ValidationFindingCode | string;
      message: string;
      category: "catalog";
    } & LoadIssueLocation);

export type LoadOutcome<T> =
  | { ok: true; value: T; issues?: LoadIssue[] }
  | { ok: false; issues: LoadIssue[] };

export function loadFailure<T>(issues: LoadIssue[]): LoadOutcome<T> {
  return { ok: false, issues };
}

export function loadSuccess<T>(value: T, issues?: LoadIssue[]): LoadOutcome<T> {
  if (issues && issues.length > 0) {
    return { ok: true, value, issues };
  }
  return { ok: true, value };
}
