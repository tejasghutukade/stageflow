/**
 * The artifact full-text table as it stands since migration 041: migration 027's columns plus
 * `owner_scope`, so two owners can index the same storage key. `key` and `owner_scope` are
 * UNINDEXED: rows are addressed by them, never matched on them.
 */
export function artifactFtsSql(table = "artifact_fts"): string {
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
  title,
  description,
  tags,
  summary,
  owner,
  body,
  project_root_id UNINDEXED,
  key UNINDEXED,
  owner_scope UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
)`;
}
