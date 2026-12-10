// A different key from SWEEP_LOCK_KEY (0x77_6b_66_31), as sweep-lock.ts requires: "Any other
// advisory-lock user in this database must pick a different one."
//
// Kept although the backend chart now runs a single replica (with a Recreate strategy): the lock is
// one of the pieces a future multi-replica migration reuses, next to sweep-lock.ts and eval-lock.ts,
// and it costs nothing today. Without it two replicas would deliver some notifications twice. The
// dedupe index guards against publishing an event twice, not against two replicas delivering one row
// at the same moment.
export const NOTIFICATION_DRAIN_LOCK_KEY = 0x6e_74_66_31 // "ntf1"
