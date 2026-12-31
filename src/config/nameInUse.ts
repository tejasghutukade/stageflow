/** A taken name is reported as a name, never as the file that holds it. */
export function nameInUse(kind: string, name: string): string {
  return `${kind} name "${name}" is already in use`;
}
