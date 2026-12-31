/**
 * Ref for the selected card or row: a default or deep-linked choice can sit off screen.
 * One stable function, so React calls it only when the selection moves.
 */
export function scrollSelectedIntoView(el: HTMLElement | null): void {
  el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}
