// The same code-unit comparator the application uses (`src/utils/order.ts`), for the build-time
// generators. They cannot import the TypeScript module — these run as plain node scripts — so the
// contract is restated rather than shared.
//
// It matters more here than in the app: every generator below writes an artefact that is committed
// and reviewed as a diff. A `localeCompare` order would tie that diff to the collation of whichever
// machine ran the generator, so the same input would produce a spurious reordering on somebody
// else's checkout.

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function byCodeUnit(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
