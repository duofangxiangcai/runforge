import { itPosix } from './posix'

// Test-only helper for a case that observes a permission refusal (EACCES from a file mode).
//
// Root writes through any file mode, so as root such a refusal cannot be observed at all, and CI runs
// its jobs as root. An early `return` inside the test used to hide that: the case reported green
// while asserting nothing. This skips it instead, so the summary says it did not run.
//
// The refusal is also a POSIX property (on Windows a read-only file answers EPERM, and a directory
// mode refuses nothing), hence `itPosix` underneath. Keep a case under this helper as small as the
// refusal: whatever the test checks besides it holds for root too and belongs in a case of its own.
const asRoot = process.getuid?.() === 0

export const itPosixNonRoot = asRoot ? it.skip : itPosix
