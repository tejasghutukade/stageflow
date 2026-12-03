import { Cause, Effect, Exit } from "effect";
import {
  EnvelopeError,
  type StageEnvelope,
} from "../types/envelope.js";

function qualifyEnvelopeMessage(pathPrefix: string, message: string): string {
  if (!pathPrefix) {
    return message;
  }
  if (message === "envelope must be an object") {
    return `${pathPrefix} must be an object`;
  }
  return `${pathPrefix}.${message}`;
}

function rejectEnvelope(message: string) {
  return Effect.fail(new EnvelopeError(message));
}

function rejectAt(pathPrefix: string, message: string) {
  return rejectEnvelope(qualifyEnvelopeMessage(pathPrefix, message));
}

const assertRequiredEnvelopeEffect = (
  value: unknown,
  pathPrefix: string,
): Effect.Effect<StageEnvelope, EnvelopeError> =>
  Effect.gen(function* () {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return yield* rejectAt(pathPrefix, "envelope must be an object");
    }

    const record = value as Record<string, unknown>;
    const status = record.status;
    if (status !== "success" && status !== "failure") {
      return yield* rejectAt(
        pathPrefix,
        'status must be "success" or "failure"',
      );
    }

    if (typeof record.summary !== "string" || record.summary.trim() === "") {
      return yield* rejectAt(pathPrefix, "summary must be a non-empty string");
    }

    if (!("artifacts" in record)) {
      return yield* rejectAt(pathPrefix, "artifacts field is required");
    }
    if (!Array.isArray(record.artifacts)) {
      return yield* rejectAt(pathPrefix, "artifacts must be an array");
    }
    if (!record.artifacts.every((item) => typeof item === "string")) {
      return yield* rejectAt(
        pathPrefix,
        "artifacts must be an array of strings",
      );
    }

    const envelope: StageEnvelope = {
      status,
      summary: record.summary,
      artifacts: record.artifacts as string[],
    };

    if (record.fork_choice !== undefined) {
      if (
        !Array.isArray(record.fork_choice) ||
        !record.fork_choice.every((item) => typeof item === "string")
      ) {
        return yield* rejectAt(
          pathPrefix,
          "fork_choice must be an array of strings",
        );
      }
      envelope.fork_choice = record.fork_choice as string[];
    }

    if (record.clone_forks !== undefined) {
      return yield* rejectAt(
        pathPrefix,
        '"clone_forks" is no longer supported — use a Clone Chain instead',
      );
    }

    if (record.feedback_loop !== undefined) {
      if (
        record.feedback_loop === null ||
        typeof record.feedback_loop !== "object" ||
        Array.isArray(record.feedback_loop)
      ) {
        return yield* rejectAt(pathPrefix, "feedback_loop must be an object");
      }
      const feedbackLoop = record.feedback_loop as Record<string, unknown>;
      if (feedbackLoop.action === "continue") {
        for (const key of Object.keys(feedbackLoop)) {
          if (key !== "action" && key !== "target") {
            return yield* rejectAt(
              pathPrefix,
              `feedback_loop: unknown key "${key}"`,
            );
          }
        }
        if (feedbackLoop.target !== undefined) {
          return yield* rejectAt(
            pathPrefix,
            "feedback_loop.target is not allowed for action continue",
          );
        }
        envelope.feedback_loop = { action: "continue" };
      } else if (feedbackLoop.action === "send_back") {
        for (const key of Object.keys(feedbackLoop)) {
          if (key !== "action" && key !== "target") {
            return yield* rejectAt(
              pathPrefix,
              `feedback_loop: unknown key "${key}"`,
            );
          }
        }
        if (
          typeof feedbackLoop.target !== "string" ||
          feedbackLoop.target.trim() === ""
        ) {
          return yield* rejectAt(
            pathPrefix,
            "feedback_loop.target must be a non-empty string for action send_back",
          );
        }
        envelope.feedback_loop = {
          action: "send_back",
          target: feedbackLoop.target,
        };
      } else {
        return yield* rejectAt(
          pathPrefix,
          'feedback_loop.action must be "continue" or "send_back"',
        );
      }
    }

    if (record.checklist_attestations !== undefined) {
      if (!Array.isArray(record.checklist_attestations)) {
        return yield* rejectEnvelope("checklist_attestations must be an array");
      }
      const ids = new Set<string>();
      const attestations: NonNullable<StageEnvelope["checklist_attestations"]> =
        [];
      for (let index = 0; index < record.checklist_attestations.length; index++) {
        const item = record.checklist_attestations[index];
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          return yield* rejectEnvelope(
            `checklist_attestations[${index}] must be an object`,
          );
        }
        const attestation = item as Record<string, unknown>;
        if (
          typeof attestation.check_id !== "string" ||
          attestation.check_id.trim() === ""
        ) {
          return yield* rejectEnvelope(
            `checklist_attestations[${index}].check_id must be a non-empty string`,
          );
        }
        if (ids.has(attestation.check_id)) {
          return yield* rejectEnvelope(
            `checklist_attestations contains duplicate check_id "${attestation.check_id}"`,
          );
        }
        ids.add(attestation.check_id);
        if (
          !Array.isArray(attestation.items) ||
          !attestation.items.every((entry) => typeof entry === "string")
        ) {
          return yield* rejectEnvelope(
            `checklist_attestations[${index}].items must be an array of strings`,
          );
        }
        attestations.push({
          check_id: attestation.check_id,
          items: attestation.items as string[],
        });
      }
      envelope.checklist_attestations = attestations;
    }

    if (record.payload !== undefined) {
      if (
        record.payload === null ||
        typeof record.payload !== "object" ||
        Array.isArray(record.payload)
      ) {
        return yield* rejectAt(
          pathPrefix,
          "payload must be an object when present",
        );
      }
      envelope.payload = record.payload as Record<string, unknown>;
    }

    if (record.stage_id !== undefined) {
      if (typeof record.stage_id !== "string") {
        return yield* rejectAt(
          pathPrefix,
          "stage_id must be a string when present",
        );
      }
      envelope.stage_id = record.stage_id;
    }

    if (record.notes !== undefined) {
      if (typeof record.notes !== "string") {
        return yield* rejectAt(pathPrefix, "notes must be a string when present");
      }
      envelope.notes = record.notes;
    }

    return envelope;
  });

export function assertRequiredEnvelope(
  value: unknown,
  pathPrefix: string = "",
): StageEnvelope {
  return runEffectSync(assertRequiredEnvelopeEffect(value, pathPrefix));
}

export function isAdvancingEnvelope(envelope: StageEnvelope): boolean {
  return envelope.status === "success";
}

function runEffectSync<A, E>(effect: Effect.Effect<A, E>): A {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw squashedError(Cause.squash(exit.cause));
}

function squashedError(squashed: unknown): Error {
  if (squashed instanceof Error) {
    return squashed;
  }
  if (typeof squashed === "string") {
    return new Error(squashed);
  }
  return new Error("Effect failed");
}
