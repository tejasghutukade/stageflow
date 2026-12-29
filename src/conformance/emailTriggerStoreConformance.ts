import { describe, expect, it } from "vitest";
import type { EmailTriggerRule, EmailTriggerStorePort, StoredEmailDispatch } from "../email/triggerStorePort.js";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";

const OTHER = ownerScope("other");
const AT = "2026-01-01T00:00:00.000Z";

function rule(triggerId: string): EmailTriggerRule {
  return {
    triggerId, version: 1, activeAfter: AT, enabled: true, accountId: "account", folder: "INBOX",
    pipeline: "focused.pipeline.yaml", task: { id: "task", goal: "goal" }, includeBody: false, bodyLimit: 8192,
  };
}

function dispatch(dispatchKey: string, eventId = "event-1"): StoredEmailDispatch {
  return {
    dispatchKey, eventId, triggerId: "rule", ruleVersion: 1, accountId: "account", status: "pending", attempts: 0,
    rule: rule("rule"),
    event: {
      type: "email.received", version: 1, eventId, accountId: "account", receivedAt: AT, detectedAt: AT,
      message: { ref: { accountId: "account", id: "ref" }, from: [], to: [], subject: "subject", receivedAt: AT, unread: true, flagged: false },
    },
  };
}

/** A dispatch no store can hold: it neither serialises nor clones. */
function unstorable(dispatchKey: string): StoredEmailDispatch {
  const value = dispatch(dispatchKey) as StoredEmailDispatch & { self?: unknown; fn?: unknown };
  value.self = value;
  value.fn = () => {};
  return value;
}

function evaluation(eventId: string, ...dispatches: StoredEmailDispatch[]) {
  return { eventId, detectedAt: AT, dispatches };
}

async function keys(store: EmailTriggerStorePort, owner = LOCAL_OWNER): Promise<string[]> {
  return (await store.listDispatches(owner)).map(value => value.dispatchKey);
}

/** Shared behaviour every `EmailTriggerStorePort` implementation must have. */
export function defineEmailTriggerStoreConformance(
  name: string,
  create: () => Promise<EmailTriggerStorePort> | EmailTriggerStorePort,
): void {
  describe(`EmailTriggerStorePort conformance: ${name}`, () => {
    it("round-trips rules, ordered by id", async () => {
      const store = await create();
      await store.putRule(LOCAL_OWNER, rule("b"));
      await store.putRule(LOCAL_OWNER, rule("a"));
      await store.putRule(LOCAL_OWNER, { ...rule("b"), version: 2 });
      expect(await store.listRules(LOCAL_OWNER)).toEqual([rule("a"), { ...rule("b"), version: 2 }]);
      expect(await store.getRule(LOCAL_OWNER, "a")).toEqual(rule("a"));
      await store.deleteRule(LOCAL_OWNER, "a");
      expect(await store.getRule(LOCAL_OWNER, "a")).toBeUndefined();
    });

    it("records an evaluation once, with its dispatches", async () => {
      const store = await create();
      expect(await store.hasEvaluation(LOCAL_OWNER, "event-1")).toBe(false);
      expect(await store.recordEvaluation(LOCAL_OWNER, evaluation("event-1", dispatch("b"), dispatch("a")))).toBe(true);
      expect(await store.hasEvaluation(LOCAL_OWNER, "event-1")).toBe(true);
      expect(await store.recordEvaluation(LOCAL_OWNER, evaluation("event-1", dispatch("c")))).toBe(false);
      expect(await keys(store)).toEqual(["b", "a"]);
      expect(await store.getDispatch(LOCAL_OWNER, "a")).toEqual(dispatch("a"));
    });

    it("writes nothing when a dispatch of the evaluation cannot be stored", async () => {
      const store = await create();
      await expect(store.recordEvaluation(LOCAL_OWNER, evaluation("event-1", dispatch("a"), unstorable("b")))).rejects.toThrow();
      expect(await store.hasEvaluation(LOCAL_OWNER, "event-1")).toBe(false);
      expect(await keys(store)).toEqual([]);
    });

    it("adds none of a batch when one dispatch cannot be stored", async () => {
      const store = await create();
      await expect(store.addDispatches(LOCAL_OWNER, [dispatch("a"), unstorable("b")])).rejects.toThrow();
      expect(await keys(store)).toEqual([]);
    });

    it("keeps the first dispatch of a key and its place when saved", async () => {
      const store = await create();
      await store.addDispatches(LOCAL_OWNER, [dispatch("a"), dispatch("b")]);
      await store.addDispatches(LOCAL_OWNER, [dispatch("a", "event-2")]);
      expect((await store.getDispatch(LOCAL_OWNER, "a"))?.eventId).toBe("event-1");
      await store.saveDispatch(LOCAL_OWNER, { ...dispatch("a"), status: "started", runId: "run-1" });
      expect((await store.listDispatches(LOCAL_OWNER)).map(value => [value.dispatchKey, value.status])).toEqual([["a", "started"], ["b", "pending"]]);
    });

    it("retires dispatches into handled keys that are never added again", async () => {
      const store = await create();
      await store.addDispatches(LOCAL_OWNER, [dispatch("a"), dispatch("b")]);
      expect(await store.isHandled(LOCAL_OWNER, "a")).toBe(false);
      await store.retireDispatches(LOCAL_OWNER, ["a"]);
      expect(await store.isHandled(LOCAL_OWNER, "a")).toBe(true);
      await store.addDispatches(LOCAL_OWNER, [dispatch("a")]);
      expect(await keys(store)).toEqual(["b"]);
    });

    it("keeps each owner's rows apart", async () => {
      const store = await create();
      await store.putRule(LOCAL_OWNER, rule("shared"));
      await store.recordEvaluation(LOCAL_OWNER, evaluation("event-1", dispatch("a")));
      expect(await store.listRules(OTHER)).toEqual([]);
      expect(await store.getRule(OTHER, "shared")).toBeUndefined();
      expect(await store.hasEvaluation(OTHER, "event-1")).toBe(false);
      expect(await keys(store, OTHER)).toEqual([]);
      expect(await store.getDispatch(OTHER, "a")).toBeUndefined();

      await store.putRule(OTHER, { ...rule("shared"), version: 7 });
      expect(await store.recordEvaluation(OTHER, evaluation("event-1", dispatch("a")))).toBe(true);
      await store.saveDispatch(OTHER, { ...dispatch("a"), status: "failed" });
      expect(await store.getDispatch(LOCAL_OWNER, "a")).toEqual(dispatch("a"));
      await store.retireDispatches(OTHER, ["a"]);
      await store.deleteRule(OTHER, "shared");
      expect(await store.getRule(LOCAL_OWNER, "shared")).toEqual(rule("shared"));
      expect(await store.isHandled(LOCAL_OWNER, "a")).toBe(false);
      expect(await keys(store)).toEqual(["a"]);
    });
  });
}
