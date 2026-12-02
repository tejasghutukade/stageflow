import { describe, expect, it } from "vitest";
import { shortRevision } from "./shortRevision";

describe("shortRevision", () => {
  it("drops the sha256 prefix and keeps 12 hex characters", () => {
    expect(shortRevision("sha256:ac07ecd3e467d5453b8965aa7f386119b13eb7ace909606bf783a9766c95a8d0")).toBe("ac07ecd3e467");
  });
});
