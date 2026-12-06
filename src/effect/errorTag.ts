import { Data } from "effect";

export function defineErrorTag<T extends abstract new (...args: never[]) => Error>(
  errorClass: T,
  tag: string,
): void {
  Object.defineProperty(errorClass.prototype, "_tag", {
    value: tag,
    enumerable: false,
    writable: false,
    configurable: true,
  });
}

export class UntypedFailure extends Data.TaggedError("UntypedFailure")<{
  readonly message: string;
}> {
  constructor(args: { readonly message: string }) {
    super(args);
    this.name = "Error";
  }
}

export function toUntypedFailure(cause: unknown, fallbackMessage?: string): UntypedFailure {
  if (cause instanceof Error) return cause as UntypedFailure;
  return new UntypedFailure({ message: fallbackMessage ?? String(cause) });
}

export function isTagged<Tag extends string>(
  value: unknown,
  tag: Tag,
): value is Error & { readonly _tag: Tag } {
  return value instanceof Error && (value as { _tag?: unknown })._tag === tag;
}
