import { parseAuthorSession, type AuthorSessionRecord, type AuthorSessionStorePort } from "../agents/authorSessionStore.js";
import type { DraftStorePort } from "./draftStore.js";

/** Agent Author sessions kept in a drafts store, for a Host given `stores.drafts` and no `stores.authorSessions`. */
export function authorSessionStoreFromDrafts(drafts: DraftStorePort): AuthorSessionStorePort {
  return {
    async get(owner, sessionId) {
      return parseAuthorSession(await drafts.get(owner, "author_session", sessionId)) ?? undefined;
    },
    async put(owner, record) {
      await drafts.put(owner, "author_session", record.id, record);
    },
    async delete(owner, sessionId) {
      return drafts.delete(owner, "author_session", sessionId);
    },
    async list(owner) {
      return (await drafts.list(owner, "author_session"))
        .map(parseAuthorSession)
        .filter((record): record is AuthorSessionRecord => record !== null);
    },
  };
}
