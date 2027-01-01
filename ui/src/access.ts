import { useHostInfo, type HostAccess } from "./hostInfo";

export type ControlScope = HostAccess["scope"];

const RANK: Record<ControlScope, number> = { read: 0, drive: 1, manage: 2 };

/** Cosmetic only: the Host checks every request. A Host that reports no scope limits nothing. */
export function accessAllows(access: HostAccess | undefined, need: ControlScope): boolean {
  return access === undefined || RANK[access.scope] >= RANK[need];
}

export function useMay(need: ControlScope): boolean {
  return accessAllows(useHostInfo().access, need);
}

/** Whether a Host with a profile leaves `need`-only screens out for this caller, rather than showing them disabled. */
export function useHiddenBelow(need: ControlScope): boolean {
  const { profile, access } = useHostInfo();
  return profile !== undefined && !accessAllows(access, need);
}
