// `UC-KNOW-22`'s first scenario has a wiki event re-index the search AND invalidate the injection
// and guideline caches (know-knowledge-and-context-architecture.md:651-656). The port is
// `KnowledgeCachePort` (`write-shapes.ts`); this file holds its injection token. The implementation
// is `harness/session/session-knowledge-cache.ts`, bound in `kb-write.module.ts`: the caches live in
// the session module, which owns the hooks that read them.
//
// One thing every implementation has to know, because the receiver will not say it: the
// invalidation fires when the re-index is TRIGGERED, not when it finishes. `RefreshQueue.trigger`
// only schedules, and the receiver invalidates immediately after it, which is the order the corpus
// scenario states and the order the specs assert. A cache that re-warms itself by reading the store
// therefore re-warms from the PRE-write index and stays stale until something invalidates it again.
//
// The session cache drops its entries instead, which avoids that, but it does not close the window
// entirely: a session that resolves between the event and the end of the re-index reads the old
// index and remembers it. Nothing fires a second invalidation. What catches it is the hook's next
// revision request, which compares the store with what the session holds and forgets the entry when
// they differ (`SessionResolutionService.revisions`). A session whose hook never asks stays stale
// until the next wiki event or until the entry is evicted.

export const KNOWLEDGE_CACHE = Symbol('KNOWLEDGE_CACHE')
