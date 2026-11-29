import type { CallerSurface } from "../server/requestAuthContext.js";
import { LOCAL_OWNER, type OwnerScope } from "./ownerScope.js";

export type OwnerResolveInput = { surface: CallerSurface; callerId: string | null };

export type OwnerResolver = (input: OwnerResolveInput) => OwnerScope;

export const localOwnerResolver: OwnerResolver = () => LOCAL_OWNER;
