# Cursor Pagination Without the Duplicates: Keyset Pages That Survive Concurrent Inserts

Every list API eventually meets the same bug report: "I scrolled and saw the
same item twice — and another one never appeared." The cause is usually not
the front end. It is `OFFSET`, counting from the top of a list that changed
between page 1 and page 2. This tutorial replaces offset counting with a
keyset cursor: each page asks for "rows strictly after the last row I saw,"
so inserts at the top cannot shift what comes next. The runnable reference
and its tests are in this repository; every claim below is asserted there.

## Reproduce the bug first

Fetch page 1 with `LIMIT 10 OFFSET 0`. Before page 2, another user inserts a
newer row. `LIMIT 10 OFFSET 10` now counts ten rows from a list that grew by
one at the top, so the last row of page 1 is also the first row of page 2 —
and symmetrically, a deletion makes a row vanish between pages. The test
suite keeps this naive version as a negative control: it asserts the repeat
actually happens, so the fix is measured against a reproduced failure, not a
hypothetical one.

## The contract

A cursor is an opaque token naming the last row of the previous page. The
client never builds or edits it; the server validates it and rejects garbage
with an error instead of silently restarting from page 1 (a silent restart
looks exactly like the duplicate bug to the user). Page size is bounded
server-side — here 1 to 100 — because an unbounded `limit` is a denial-of-
service invitation. The response carries `hasMore` and `nextCursor`; when
`hasMore` is false, `nextCursor` is null, and clients stop.

## The tie-breaker is the whole trick

Sorting by `created_at` alone is not a total order: bulk imports and fast
writes create many rows with one timestamp. A cursor holding only the
timestamp cannot say which of those tied rows were already shown, so it
skips or repeats them. The fix is a composite order — `(created_at DESC,
id DESC)` — and a cursor carrying both values. The next page is then one
predicate:

```sql
WHERE (created_at, id) < (:cursor_ts, :cursor_id)
ORDER BY created_at DESC, id DESC
LIMIT :limit
```

backed by a composite index on `(created_at DESC, id DESC)`. The database
seeks straight to the cursor position instead of scanning and discarding
`OFFSET` rows, which is also why deep pages stay fast: page 10,000 costs
about the same as page 2, while `OFFSET 100000` makes the engine walk past
100,000 rows to throw them away. The test suite walks 50 rows squeezed into
5 distinct timestamps, seven at a time, and asserts every id appears exactly
once, in order.

## What you give up, honestly

Keyset pagination is not free. There is no "jump to page 47" — cursors only
move forward (and backward with the mirrored predicate), so numbered-page
UIs need offset or a hybrid. A total count is a separate, potentially
expensive `COUNT(*)`; many APIs omit it or estimate it. The sort order is
baked into the cursor, so changing sort mid-walk invalidates outstanding
cursors — version the token if you expect that. Filters must be part of the
contract too: a cursor minted under one filter set applied to another gives
nonsense pages, so either bind the filter hash into the token or document
that cursors are only valid for the query that produced them. And the
cursor is opaque, not secret: it encodes a position, not a permission —
authorization still applies to every page query.

## Testing the walk, not just the page

Single-page tests miss pagination bugs; the failures live between pages.
Test the whole walk (concatenated pages equal the full ordered set, no
repeats), test stability under insert and delete between pages, test the
cursor at the very last row (empty page, no next cursor), and test hostile
input: tampered tokens, wrong types, oversized strings, out-of-range limits.
Keep the broken offset version in the suite as a negative control so a
future refactor cannot quietly reintroduce it. This repository's suite
runs ten scenarios: the exact-once tied walk, insert stability, the offset
negative control, last-row cursor, hostile tokens, bounded limit,
hasMore agreement, cursor-row deletion, filter-scope binding, and the
direction-mismatch negative control.

## Production details that decide whether this works

**The index is the feature.** The predicate only stays fast if a composite
index matches the full sort order, direction included:
`CREATE INDEX ... ON items (created_at DESC, id DESC)`. An index on
`created_at` alone forces the engine to sort tied rows on every page; an
index with the tie-breaker in the opposite direction cannot serve the
predicate as a single seek. Verify with `EXPLAIN` (or your engine's plan
output) on production-like volume: you want an index seek/range scan with
no separate sort step, and a row estimate close to the page size, not to
the table size. If the plan shows a scan plus sort, the cursor is correct
but the latency promise is not — fix the index before blaming the pattern.

**Sort keys must not be NULL.** `NULL` has no position in the order: engines
disagree on whether nulls sort first or last, and comparisons like
`(created_at, id) < (?, ?)` evaluate to unknown, not true, for null
timestamps — those rows silently disappear from every page after the first.
Make the sort column `NOT NULL` (default it at insert), or paginate on a
coalesced expression and index that exact expression. Do not paper over it
in application code; the predicate and the index must describe the same
total order.

**Bind the cursor to the query.** A cursor is only meaningful for the filter
set and sort that minted it. Reused under a different filter it does not
error — it returns a plausible-looking wrong page, the worst kind of bug.
The reference implementation binds a scope fingerprint (filter + sort) into
the token and rejects mismatches with the same `INVALID_CURSOR` error as
garbage input; the test suite asserts both the exact filtered walk and the
rejection. Version the token format too (`v1.` prefix or a version field),
so a future sort change invalidates old cursors loudly instead of
misreading them.

**The cursor names a position, not a row.** Because the predicate compares
values, deleting the exact row a cursor points at between pages changes
nothing: the next page still starts strictly after that position. The suite
asserts this explicitly, because the intuitive implementation — look up the
cursor row, then take what follows — breaks precisely here. The same
property covers updates: if a row's `created_at` is edited mid-walk it can
move across the cursor boundary and repeat or vanish; if your domain allows
sort-key mutation, paginate on an immutable key (insertion sequence, id) or
accept and document the anomaly.

**Direction mismatch is a silent killer.** If the `ORDER BY` says
`id ASC` while the predicate assumes `id DESC` for ties, tied rows are
skipped or the walk cycles without terminating. The suite keeps this as a
second negative control with a bounded walk: the failure is demonstrated,
not just described. Review rule: sort clause, predicate, and index are one
decision — change them together or not at all.

## When OFFSET is actually fine

Keyset is not a religion. Offset pagination is acceptable when the list is
small and bounded (admin tables, settings screens), when users genuinely
need numbered pages or random access, when the data barely changes between
requests, or when deep pages are rare enough that scanning discarded rows
costs nothing measurable. It is the wrong tool for infinite scroll over a
growing, concurrently written table — exactly where the duplicate bug
report comes from. Hybrid designs exist (keyset for the feed, offset for
the admin grid over the same table); choosing per surface is engineering,
not inconsistency.

## Opaque is not signed

Base64url encoding makes a cursor opaque to casual readers; it does not
make it tamper-proof. A client can decode it, edit the position, and jump
around the list. That is harmless when every page query still applies the
caller's authorization and filters — the cursor grants no access by itself.
Sign the token (HMAC, as in webhook verification) only when position itself
is sensitive: paid-tier ordering, anti-scraping rate limits tied to walk
depth, or cursors that embed tenant identifiers. Signing without that
reason adds key management for no security gain; not signing when position
is sensitive is an information leak. Decide explicitly, and write the
decision in the API contract.

## Scope of this reference

The code here is an in-memory, single-process teaching model of the keyset
pattern — it proves the ordering, cursor, and validation contract, not
database performance. In production the same predicate runs against the
composite index above; measure with `EXPLAIN` on your data volume before
promising latency numbers. What transfers unchanged is the contract:
composite order, opaque validated cursor, bounded limit, and a walk test
that would catch the duplicate before your users do.
