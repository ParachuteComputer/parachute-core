# History provenance visibility

**Since T-685 (round 5b), a tag-restricted session reads no history at all.** Versions don't record the tags a note
had when they were saved, so a note written under a tag outside the session's scope (or with none), redacted and then
tagged into scope still held the secret in its earlier versions, and the session could read and restore them. REST
version lists, version and import reads and restore answer `403 tag_scope_violation`; MCP `{versions}` returns the
same refusal. Grants and skills pins keep their empty history. This holds until versions record their tags.

The rest of this page is the earlier rule, kept for the projection that unrestricted reads still share:
tag-restricted sessions could read the versions of notes currently visible to them,
but REST and scoped MCP omitted the top-level `actor` and `via` fields from both
version lists and individual native/imported version reads.

This is a response projection, not a storage migration. Unrestricted sessions,
including administrators, retain provenance. An administrator using a
tag-restricted token still receives the restricted projection. An empty tag
list retains its existing unrestricted meaning. Read/write/admin verb checks
and note visibility checks remain unchanged.

This does not anonymize user-authored content or metadata, nor change live-note
attribution or restore permissions. Historical identities written into a note's
body remain part of that note. Deleted-note and missing-version rules are unchanged.

Hosted consumers must apply the same core `projectHistoryProvenance` projection
after establishing note visibility. This change wires the self-hosted REST/MCP
doors; it does not claim hosted history support is already implemented.

Policy approved by Aaron on 2026-09-17; resolves the tag-scoped disclosure
decision in vault#736.
