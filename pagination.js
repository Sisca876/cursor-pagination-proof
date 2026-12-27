'use strict';
// Keyset (cursor) pagination reference: stable under concurrent inserts,
// unlike OFFSET which shifts rows between pages. In-memory, single-process
// teaching model of the SQL keyset pattern:
//   WHERE (created_at, id) < (:cursor_ts, :cursor_id)
//   ORDER BY created_at DESC, id DESC LIMIT :n
// backed by a composite index on (created_at DESC, id DESC).

// A cursor may be bound to a query scope (filter + sort fingerprint).
// Reusing it under a different filter/sort is rejected instead of
// silently returning nonsense pages.
function encodeCursor(row, scope = null) {
  const payload = { t: row.createdAt, i: row.id };
  if (scope !== null) payload.s = scope;
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor, scope = null) {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) {
    throw Object.assign(new Error('invalid cursor'), { code: 'INVALID_CURSOR' });
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid cursor'), { code: 'INVALID_CURSOR' });
  }
  if (!Number.isFinite(parsed.t) || !Number.isInteger(parsed.i)) {
    throw Object.assign(new Error('invalid cursor'), { code: 'INVALID_CURSOR' });
  }
  if ((parsed.s ?? null) !== scope) {
    throw Object.assign(new Error('cursor scope mismatch'), { code: 'INVALID_CURSOR' });
  }
  return parsed;
}

// rows: array kept sorted by (createdAt DESC, id DESC) — the composite order.
// The id tie-breaker is what makes the cursor unambiguous when many rows
// share one timestamp; a timestamp-only cursor skips or repeats rows.
function pageKeyset(rows, { cursor = null, limit = 20, scope = null } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw Object.assign(new Error('limit must be 1..100'), { code: 'INVALID_LIMIT' });
  }
  let start = 0;
  if (cursor !== null) {
    const { t, i } = decodeCursor(cursor, scope);
    start = rows.findIndex(r => r.createdAt < t || (r.createdAt === t && r.id < i));
    if (start === -1) start = rows.length;
  }
  const items = rows.slice(start, start + limit);
  const hasMore = start + limit < rows.length;
  return {
    items,
    nextCursor: hasMore && items.length ? encodeCursor(items[items.length - 1], scope) : null,
    hasMore,
  };
}

// The naive version, kept as a negative control: OFFSET counts from the top
// every time, so an insert between page 1 and page 2 repeats a row.
function pageOffset(rows, { offset = 0, limit = 20 } = {}) {
  return { items: rows.slice(offset, offset + limit) };
}

function sortRows(rows) {
  return [...rows].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
}

module.exports = { encodeCursor, decodeCursor, pageKeyset, pageOffset, sortRows };
