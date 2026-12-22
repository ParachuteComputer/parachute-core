# History provenance visibility

**Since T-685 (round 5b), a tag-restricted session reads no history at all.** Versions don't record the tags a note
had when they were saved, so a note written under a tag outside the session's scope (or with none), redacted and then
tagged into scope still held the secret in its earlier versions, and the session could read and restore them. REST
version lists, version and import reads and restore answer `403 tag_scope_violation`; MCP `{versions}` returns the
same refusal. Grants and skills pins keep their empty history. This holds until versions record their tags.

Hosted doors must refuse the same way. The earlier rule (2026-09-17) let a tag-restricted session read the
versions of notes it can see, with the top-level `actor`, `via` and `via_kind` removed by
`core/src/history-visibility.ts` `projectHistoryProvenance`. No door here calls it now; it stays only because the
hosted door (parachute-cloud) still imports it, and goes once that door refuses as above. Stored provenance is unchanged, and unrestricted sessions,
including administrators, read it in full. An empty tag list keeps its unrestricted meaning.

A type's `max_versions` is for size, not privacy. It drops a record's oldest versions for good, but the newest ones
stay, and so do deleted records' history and copies in exports and backups. To remove something written by mistake,
erase the record's history. Only an admin sets a cap, or changes a record's types so that it follows a smaller one, since that deletes. Which types hold the most history
(`history_by_type` in `doctor`) and how much a new cap reaches (`over_limit`) are told to unrestricted sessions only.

Policy approved by Aaron on 2026-09-17 (vault#736); reversed by T-685 round 5b, pending his sign-off.
