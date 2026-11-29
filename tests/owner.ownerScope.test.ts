import { describe, expect, it } from "vitest";
import {
  getRequestOwner,
  runWithOwner,
} from "../src/owner/context.js";
import {
  LOCAL_OWNER,
  OwnerScopeError,
  ownerScope,
  sameOwner,
} from "../src/owner/ownerScope.js";
import { localOwnerResolver } from "../src/owner/resolve.js";

describe("ownerScope", () => {
  it("accepts valid ids", () => {
    expect(ownerScope("local").id).toBe("local");
    expect(ownerScope("a").id).toBe("a");
    expect(ownerScope("user_1-abc").id).toBe("user_1-abc");
    expect(ownerScope("x".repeat(63)).id).toHaveLength(63);
  });

  it("rejects invalid ids", () => {
    for (const id of ["", "Local", "has space", "_lead", "-lead", "a/b", "x".repeat(64)]) {
      expect(() => ownerScope(id)).toThrow(OwnerScopeError);
      try {
        ownerScope(id);
      } catch (err) {
        expect(err).toMatchObject({ code: "OWNER_SCOPE_INVALID" });
      }
    }
  });

  it("LOCAL_OWNER.id is local", () => {
    expect(LOCAL_OWNER.id).toBe("local");
  });

  it("sameOwner compares ids", () => {
    expect(sameOwner(LOCAL_OWNER, ownerScope("local"))).toBe(true);
    expect(sameOwner(LOCAL_OWNER, ownerScope("other"))).toBe(false);
  });

  it("localOwnerResolver always returns LOCAL_OWNER", () => {
    expect(localOwnerResolver({ surface: "rest", callerId: null })).toBe(LOCAL_OWNER);
    expect(localOwnerResolver({ surface: "mcp", callerId: "c" })).toBe(LOCAL_OWNER);
  });
});

describe("runWithOwner / getRequestOwner", () => {
  it("throws OWNER_SCOPE_MISSING outside runWithOwner", () => {
    expect(() => getRequestOwner()).toThrow(OwnerScopeError);
    try {
      getRequestOwner();
    } catch (err) {
      expect(err).toMatchObject({ code: "OWNER_SCOPE_MISSING" });
    }
  });

  it("returns the owner inside runWithOwner", () => {
    const owner = ownerScope("tenant-a");
    runWithOwner(owner, () => {
      expect(getRequestOwner()).toBe(owner);
    });
  });

  it("nested runWithOwner restores the outer owner", () => {
    const outer = ownerScope("outer");
    const inner = ownerScope("inner");
    runWithOwner(outer, () => {
      expect(getRequestOwner()).toBe(outer);
      runWithOwner(inner, () => {
        expect(getRequestOwner()).toBe(inner);
      });
      expect(getRequestOwner()).toBe(outer);
    });
  });
});
