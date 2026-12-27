# Cursor Pagination Without the Duplicates

Keyset (cursor) pagination reference with tests: stable pages under
concurrent inserts, composite `(created_at, id)` ordering that survives
timestamp ties, validated opaque cursors bound to their filter scope, bounded page size —
and two negative controls kept in the suite: the naive OFFSET version that
reproduces the duplicate-row bug, and a mismatched tie-breaker direction
that breaks the walk. Article ~1,500 words; 10/10 tests.

- Article: [SAMPLE-ARTICLE.md](SAMPLE-ARTICLE.md)
- Code: [pagination.js](pagination.js) · Tests: [test.js](test.js)
- Run: `node test.js` (zero dependencies, Node 18+)
- Captured output: [TEST-OUTPUT.txt](TEST-OUTPUT.txt); CI runs the suite on
  every push.

## Honest scope / what this does not prove

In-memory, single-process teaching model of the SQL keyset pattern. It proves
the ordering/cursor/validation contract, not database latency — production
uses the composite index and predicate shown in the article, measured with
`EXPLAIN` on real data. No random page access, no total count; cursors are
opaque positions, not authorization tokens.
