// The explicit equivalent of `Array#sort()`'s default ordering: compare by UTF-16 code unit.
//
// Deliberately NOT `String.prototype.localeCompare`. The rail layout sorts station ids so that two
// descriptors describing the same graph draw the same rail; a locale-dependent collation would make
// that drawing depend on the browser's language settings, which is the opposite of the guarantee.
// The backend sorts the same kind of identifier with the same comparator (`core/order.util.ts`) —
// the two must agree, and only a code-unit order does so across runtimes.
//
// Passing this comparator changes no existing order. It states the one we already had.
export const byCodeUnit = (a: string, b: string): number => {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
