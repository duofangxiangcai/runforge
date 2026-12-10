/**
 * The symbol an `Exposes` (or `Consumes`) entry names, read the way station 2's contract-coverage
 * gate reads it: a code span's backticks and a signature's parameter list are not part of it, so
 * `` `capitalize(str)` `` names `capitalize` and `` `Cart.add(item)` `` names `Cart.add`. Any other
 * entry comes back trimmed and unchanged.
 *
 * The one definition: station 1 owns the contract format, and station 2's contract-coverage gate and
 * module scope import it from here. Two readings of the same cell are exactly the defect of JobRun
 * 45: a contract station 1 accepts and station 2's gate can never pass.
 */
export function exposedSymbol(entry: string): string {
  const text = entry
    .trim()
    .replace(/^`(.*)`$/, '$1')
    .trim()
  // A dotted name too: a method of a class is written `Class.method(args)` (station 1 guide).
  const call = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(.*\)$/.exec(text)
  return call === null ? text : call[1]
}

// A name an export reader can yield: an identifier, optionally dotted (`Cart.add`).
const SYMBOL = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/

/** Whether the entry names an exported identifier, rather than describing something in prose. */
export const isSymbolShaped = (entry: string): boolean => SYMBOL.test(exposedSymbol(entry))
