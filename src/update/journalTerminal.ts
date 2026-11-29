import type { UpdateJournal } from "./journal.js";

export const TERMINAL_UPDATE_STEPS = new Set([
  "cancelled",
  "failed",
  "succeeded",
  "rolled_back",
  "failed_manual",
  "interrupted",
]);

export const TERMINAL_UPDATE_OUTCOME_STATUSES = new Set([
  "cancelled",
  "failed",
  "succeeded",
  "rolled_back",
  "failed_manual",
  "interrupted",
]);

export function isTerminalUpdateJournal(journal: UpdateJournal): boolean {
  if (journal.outcome !== null && TERMINAL_UPDATE_OUTCOME_STATUSES.has(journal.outcome.status)) {
    return true;
  }
  return TERMINAL_UPDATE_STEPS.has(journal.step);
}

export function isInProgressUpdateJournal(journal: UpdateJournal): boolean {
  return journal.outcome === null && !TERMINAL_UPDATE_STEPS.has(journal.step);
}