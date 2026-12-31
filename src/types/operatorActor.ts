/** Who made a change to a run: the control token, the surface it came in on, and the person the Host was told about. */
export type OperatorActor = {
  /** The control token's caller id; null when no control token is configured. */
  caller_id: string | null;
  surface: "mcp" | "rest" | "cli" | "a2a" | "webhook" | "trigger" | "schedule" | "agent" | "eval" | "hosted" | "system";
  /** Which client said it was calling. Not verified. */
  client?: "console" | "cli";
  /** The person `resolveOwner` named for the request, when it named one. */
  actor_id?: string;
  actor_name?: string;
};

export function operatorActorName(actor: OperatorActor): string {
  return actor.actor_name ?? actor.actor_id ?? actor.caller_id ?? "unauthenticated";
}

/** One line for wherever a failure reason is shown: `Abandoned by <who> via <client or surface> at <time>`. */
export function operatorActionText(reason: string | undefined, actor: OperatorActor, at?: string): string {
  const verb = reason?.includes("abandon") ? "Abandoned" : reason?.includes("cancel") ? "Cancelled" : "Stopped";
  return `${verb} by ${operatorActorName(actor)} via ${actor.client ?? actor.surface}${at ? ` at ${at}` : ""}`;
}
