'use strict';
const assert = require('node:assert');
const { pageKeyset, pageOffset, sortRows, encodeCursor } = require('./pagination');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok -', name); }

// 50 rows, heavy timestamp ties: only 5 distinct timestamps.
const rows = sortRows(Array.from({ length: 50 }, (_, k) => ({
  id: k + 1, createdAt: 1000 + (k % 5) * 100,
})));

// Walk every page with keyset: exactly the 50 ids, no repeats, no skips,
// despite the ties (this is what the id tie-breaker buys).
check('keyset walk covers all rows exactly once under timestamp ties', () => {
  const seen = [];
  let cursor = null;
  do {
    const page = pageKeyset(rows, { cursor, limit: 7 });
    seen.push(...page.items.map(r => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.strictEqual(seen.length, 50);
  assert.strictEqual(new Set(seen).size, 50);
  assert.deepStrictEqual(seen, rows.map(r => r.id));
});

// Insert a newer row between pages: keyset page 2 is unchanged...
check('keyset page 2 is stable when a newer row is inserted', () => {
  const p1 = pageKeyset(rows, { limit: 10 });
  const grown = sortRows([...rows, { id: 999, createdAt: 99999 }]);
  const p2 = pageKeyset(grown, { cursor: p1.nextCursor, limit: 10 });
  const expected = pageKeyset(rows, { cursor: p1.nextCursor, limit: 10 });
  assert.deepStrictEqual(p2.items.map(r => r.id), expected.items.map(r => r.id));
});

// ...while OFFSET repeats the last row of page 1 (negative control).
check('offset repeats a row after insert (negative control)', () => {
  const p1 = pageOffset(rows, { offset: 0, limit: 10 });
  const grown = sortRows([...rows, { id: 999, createdAt: 99999 }]);
  const p2 = pageOffset(grown, { offset: 10, limit: 10 });
  assert.strictEqual(p2.items[0].id, p1.items[p1.items.length - 1].id);
});

// Cursor pointing at the very last row: empty page, no next cursor.
check('cursor at last row yields empty final page', () => {
  const page = pageKeyset(rows, { cursor: encodeCursor(rows[rows.length - 1]), limit: 10 });
  assert.deepStrictEqual(page.items, []);
  assert.strictEqual(page.nextCursor, null);
  assert.strictEqual(page.hasMore, false);
});

check('tampered / garbage cursors are rejected, not silently restarted', () => {
  for (const bad of ['not-a-cursor', '', Buffer.from('{"t":"x","i":1}').toString('base64url'),
                     Buffer.from('{"t":1}').toString('base64url'), 'A'.repeat(600)]) {
    assert.throws(() => pageKeyset(rows, { cursor: bad }),
      e => e.code === 'INVALID_CURSOR', `cursor ${bad.slice(0, 20)}`);
  }
});

check('limit is bounded (no unbounded page size)', () => {
  for (const bad of [0, -1, 101, 1.5, '10']) {
    assert.throws(() => pageKeyset(rows, { limit: bad }), e => e.code === 'INVALID_LIMIT');
  }
});

check('hasMore/nextCursor agree on a partial last page', () => {
  const p1 = pageKeyset(rows, { limit: 48 });
  assert.strictEqual(p1.hasMore, true);
  const p2 = pageKeyset(rows, { cursor: p1.nextCursor, limit: 48 });
  assert.strictEqual(p2.items.length, 2);
  assert.strictEqual(p2.hasMore, false);
  assert.strictEqual(p2.nextCursor, null);
});


// The cursor names a position, not a row: deleting the cursor row itself
// between pages must not skip or repeat the following row.
check('deleting the cursor row between pages skips nothing', () => {
  const p1 = pageKeyset(rows, { limit: 10 });
  const cursorRowId = p1.items[p1.items.length - 1].id;
  const shrunk = rows.filter(r => r.id !== cursorRowId);
  const p2 = pageKeyset(shrunk, { cursor: p1.nextCursor, limit: 10 });
  const expected = pageKeyset(rows, { cursor: p1.nextCursor, limit: 10 });
  assert.deepStrictEqual(p2.items.map(r => r.id), expected.items.map(r => r.id));
});

// Filtered walks: filter first, then paginate the filtered order; the
// cursor is bound to that filter scope, so reusing it under another
// filter is rejected instead of returning nonsense pages.
check('filtered walk is exact and cursor is bound to its filter scope', () => {
  const filtered = sortRows(rows.filter(r => r.id % 2 === 0));
  const seen = [];
  let cursor = null;
  do {
    const page = pageKeyset(filtered, { cursor, limit: 6, scope: 'even-ids' });
    seen.push(...page.items.map(r => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepStrictEqual(seen, filtered.map(r => r.id));
  const p1 = pageKeyset(filtered, { limit: 6, scope: 'even-ids' });
  assert.throws(() => pageKeyset(rows, { cursor: p1.nextCursor, scope: 'all-ids' }),
    e => e.code === 'INVALID_CURSOR');
  assert.throws(() => pageKeyset(rows, { cursor: p1.nextCursor }),
    e => e.code === 'INVALID_CURSOR');
});

// Negative control: if the ORDER BY tie-breaker direction disagrees with
// the cursor predicate (id ASC in the sort, id DESC assumed by the
// predicate), tied rows are skipped. Sort and predicate must match.
check('mismatched tie-breaker direction breaks the walk (negative control)', () => {
  const wrongOrder = [...rows].sort((a, b) => b.createdAt - a.createdAt || a.id - b.id);
  const seen = [];
  let cursor = null;
  // Bounded walk: with mismatched directions the walk may cycle instead
  // of terminating, which is itself the failure being demonstrated.
  for (let pages = 0; pages < 20 && cursor !== undefined; pages++) {
    const page = pageKeyset(wrongOrder, { cursor, limit: 7 });
    seen.push(...page.items.map(r => r.id));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const exactlyOnce = seen.length === 50 && new Set(seen).size === 50;
  assert.ok(!exactlyOnce,
    `expected broken walk, saw ${seen.length} rows / ${new Set(seen).size} unique`);
});

console.log(`\nPASS ${passed}/10 cursor pagination scenarios`);
