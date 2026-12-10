// The explicit equivalent of `Array#sort()`'s default ordering: compare by UTF-16 code unit.
//
// Deliberately NOT `String.prototype.localeCompare`, which is what a bare `.sort()` is usually
// rewritten into. Several callers feed the sorted result straight into a digest — the wiki
// fingerprint, the descriptor revision, the canonical JSON of a harness declaration — and
// `localeCompare` orders by the runtime's ICU collation, which differs between Node builds and
// locales. That would make a stored hash depend on the machine that computed it, and every such
// hash is a skip-unchanged key: a node that orders differently re-ingests everything, forever.
//
// Passing this comparator changes no existing order. It states the one we already had.
export const byCodeUnit = (a: string, b: string): number => {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
