import { expect } from "vitest";

type Case = {
  error: Error;
  tag: string;
  name: string;
  message: string;
  ctor: new (...args: never[]) => Error;
};

export function expectTagged(c: Case): void {
  const { error } = c;
  expect((error as { _tag?: string })._tag).toBe(c.tag);
  expect(Object.keys(error)).not.toContain("_tag");
  expect(Object.getOwnPropertyNames(error)).not.toContain("_tag");
  expect(error).toBeInstanceOf(Error);
  expect(error).toBeInstanceOf(c.ctor);
  expect(error.name).toBe(c.name);
  expect(error.message).toBe(c.message);
}
