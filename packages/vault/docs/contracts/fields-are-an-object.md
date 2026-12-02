# A record's fields are an object, also when a client sends its JSON text

Contract suite: `contracts/suites/mcp/fields-shape.test.ts`. Since T-476 (Agent Building Night, 12-01).

## What a caller may rely on

- `create-record` and `update-record` take `fields` as an object of field names to values, on one record or on each
  item of `records`.
- Some MCP clients send an object argument as its JSON text (`"fields": "{\"status\":\"open\"}"`). Text that parses
  to an object is read as that object: the record stores the fields, a new type declares them (on a connection that
  may), they filter and sort, and an update merges them as it merges an object.
- Any other shape (text that isn't JSON or isn't an object, a number, a list, true or false) is refused before
  anything is written: `invalid_query`, `field: "fields"`, a hint with an example, and `index` for a batch item.
- `null`, empty text and leaving `fields` out mean nothing to set.
- `query-records`' `fields` filter is read the same way: JSON text holding an object filters like the object.

## Why

At Agent Building Night Claude, in claude.ai on a fresh Cloud vault, kept a task's status, due date and priority as
fields and "they came through as plain text and Parachute couldn't read them", so it wrote them into each task's text
and the tasks could not be filtered or sorted. Before this, the JSON text was stored as the record's fields (a new
type declared none), crashed with `internal_error` on a type that had fields, and an update spread it into one field
per character.
