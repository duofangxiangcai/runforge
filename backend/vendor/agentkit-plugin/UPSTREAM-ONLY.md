# Skills not in agentkit

`factory-bootstrap` routes stations 2, 3 and the gates to these two skills, but agentkit does not
carry them. They are copied unchanged from upstream and are not touched by
`backend/scripts/sync-agentkit-plugin.sh`. `registry.spec.ts` (UC-SUP-4) checks that each copy is
byte for byte the blob named here.

| Skill | Upstream | Commit | Blob |
| --- | --- | --- | --- |
| verification-before-completion | obra/superpowers v6.4.1 | 5bf4e78011075bcfc0dc295f0724994cd123ee71 | 7d45333cc4a49c57a80df6c1fe2fa777a207afbc |
| dispatching-parallel-agents | obra/superpowers v6.4.1 | 5bf4e78011075bcfc0dc295f0724994cd123ee71 | 3fa091b348bbe0a18eaa0e17e9092c97f7005cbe |

Pinned in WP-41.42 (2026-10-15): the copies, taken from an installed superpowers 6.4.1, are
identical to `skills/<name>/SKILL.md` at tag `v6.4.1` of `https://github.com/obra/superpowers`.

By decision of 2026-10-15 both follow `obra/superpowers` v6.4.1, and the agentkit variant registry
names that source and pins the same commit. `superpowers-content` at
`a9eb1043c8cdef05d409984a17c157c25c518bdc` still carries the older text it imported from superpowers
v5.1.0 (19 more lines in one, an older dispatch example in the other); it is deliberately not used
for these two.
