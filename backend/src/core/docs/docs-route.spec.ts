import { routeDocs, TASK_PATTERNS } from './docs-route'
import type { RoutableSource } from './docs-route'
import { DOC_TASKS } from './docs.types'

const standards: RoutableSource = {
  id: 'standards',
  entries: [
    { path: 'coding-style/index.md', description: 'Coding style entry point', repositories: [] },
    { path: 'coding-style/node.md', description: 'Node/NestJS backend style', repositories: [] },
    { path: 'coding-style/vue.md', description: 'Vue frontend style', repositories: [] },
    {
      path: 'git-convention.md',
      description: 'Conventional Commits and the AI-Contribution trailer',
      repositories: [],
    },
    { path: 'security.md', description: 'Security review and sensitive changes', repositories: [] },
    {
      path: 'testing.md',
      description: 'Test pyramid, coverage and mutation gates',
      repositories: [],
    },
  ],
}

const pk: RoutableSource = {
  id: 'pk',
  entries: [
    {
      path: 'projects/sampleapp/sampleapp-vulnerabilities.md',
      description: 'sampleapp vulnerabilities',
      repositories: ['pca/sampleapp', 'ppa/sampleapp'],
    },
    { path: 'general/logging.md', description: 'Logging conventions', repositories: [] },
  ],
}

// Cross-rank ordering fixture: all three ranks show up in a single call, and **the
// lexicographic path order is deliberately the reverse of the rank order**, so any change that
// flattens the ranks or reverts to repo-first changes the output order. Both sources hold one
// 'security.md' each (same rank, same path, differing only in source); without the source
// comparator only the input order is left, which is why the permuted test catches it.
const rankPk: RoutableSource = {
  id: 'pk',
  entries: [
    // rank 0: both task and repo match. Its path sorts last within this source — if the three
    // ranks are flattened, it drops to the back.
    {
      path: 'z-sampleapp-hardening.md',
      description: 'Security hardening for sampleapp',
      repositories: ['pca/sampleapp'],
    },
    // rank 1: task match only.
    { path: 'security.md', description: 'Security basics', repositories: [] },
    // The second entry of the same source and rank, **its path order is the reverse of its
    // insertion order** (b- sorts before security.md, yet is written after it): without the
    // path comparator, a stable sort spits the insertion order back out unchanged.
    { path: 'b-sensitive-data.md', description: 'Sensitive data handling', repositories: [] },
    // rank 2: repo match only. Its path sorts first within this source — if the three ranks are
    // flattened, it bubbles up to the front.
    {
      path: 'a-sampleapp-runbook.md',
      description: 'Runbook for the sampleapp service',
      repositories: ['pca/sampleapp'],
    },
  ],
}

const rankStandards: RoutableSource = {
  id: 'standards',
  entries: [
    // rank 1, same rank and same path as pk's 'security.md': only the source comparator can
    // put the two in a defined order.
    {
      path: 'security.md',
      description: 'Security review and sensitive changes',
      repositories: [],
    },
    // Answers to neither admission mechanism — must not show up in the result.
    {
      path: 'testing.md',
      description: 'Test pyramid, coverage and mutation gates',
      repositories: [],
    },
  ],
}

const rankInput = { task: 'security' as const, repo: 'pca/sampleapp' }

describe('routeDocs (Q1: closed enum + repo identifier)', () => {
  it('pins the exact ordered output for a fixed scenario — golden set, not "ran twice"', () => {
    // Comparing a pure function to itself (the old version of this test) cannot fail even if
    // the comparator became partial — it would just be consistently wrong twice. Pin the
    // actual shape instead: task 'edit-code' + language 'node' matches the entry point (always
    // included) and node.md (language-gated in), ranked by (source, path) since neither ranks
    // above the other on task/repo match.
    const hits = routeDocs([standards, pk], {
      task: 'edit-code',
      repo: 'workbench-demo/ai-workbench',
      language: 'node',
    })
    expect(hits).toEqual([
      {
        source: 'standards',
        path: 'coding-style/index.md',
        why: "task 'edit-code' matched 'coding-style' in the index entry",
      },
      {
        source: 'standards',
        path: 'coding-style/node.md',
        why: "task 'edit-code' matched 'coding-style' in the index entry",
      },
    ])
  })

  it('ranks task relevance above repo relevance — 0 = both, 1 = task only, 2 = repo only', () => {
    // The first round of fixes got this rule right, but no test guarded it: change it back to
    // the pre-fix repo-first version (`rank = matchedRepo ? 0 : 1`), collapse the whole thing
    // to the constant 0, or merge ranks 0 and 1, and all 13 tests stay green while the document
    // that really answers the task is pushed to the tail of the result again (original Critical
    // defect: 51/51). What is pinned here is therefore the **cross-rank order**: in the fixture
    // the lexicographic path order is deliberately the reverse of the rank order, so all three
    // of the changes above turn red.
    expect(routeDocs([rankPk, rankStandards], rankInput)).toEqual([
      {
        source: 'pk',
        path: 'z-sampleapp-hardening.md',
        why:
          "task 'security' matched 'Security' in the index entry; " +
          "repo 'pca/sampleapp' registered under 'pca/sampleapp'",
      },
      {
        source: 'pk',
        path: 'b-sensitive-data.md',
        why: "task 'security' matched 'sensitive' in the index entry",
      },
      {
        source: 'pk',
        path: 'security.md',
        why: "task 'security' matched 'security' in the index entry",
      },
      {
        source: 'standards',
        path: 'security.md',
        why: "task 'security' matched 'security' in the index entry",
      },
      {
        source: 'pk',
        path: 'a-sampleapp-runbook.md',
        why: "repo 'pca/sampleapp' registered under 'pca/sampleapp'",
      },
    ])
  })

  it('is invariant to input ordering — a comparator missing a tiebreak would leak the original array order', () => {
    // The result spans two sources, and each source holds a 'security.md' of the same rank and
    // the same path: only the source comparator can order them here; take it away and a stable
    // sort leaks the order of the sources passed in by the caller straight into the output.
    const golden = routeDocs([rankPk, rankStandards], rankInput)
    expect(new Set(golden.map((h) => h.source))).toEqual(new Set(['pk', 'standards']))
    const permuted = routeDocs(
      [
        { id: 'standards', entries: [...rankStandards.entries].reverse() },
        { id: 'pk', entries: [...rankPk.entries].reverse() },
      ],
      rankInput,
    )
    expect(permuted).toEqual(golden)
  })

  it('routes commit to the git convention, and says why', () => {
    const hits = routeDocs([standards], { task: 'commit', repo: 'workbench-demo/ai-workbench' })
    expect(hits.map((h) => h.path)).toContain('git-convention.md')
    expect(hits.find((h) => h.path === 'git-convention.md')!.why).toBeTruthy()
  })

  it('distinguishes node from vue by language — the thing vectors cannot do at this corpus size', () => {
    const node = routeDocs([standards], { task: 'edit-code', repo: 'r', language: 'node' }).map(
      (h) => h.path,
    )
    const vue = routeDocs([standards], { task: 'edit-code', repo: 'r', language: 'vue' }).map(
      (h) => h.path,
    )
    expect(node).toContain('coding-style/node.md')
    expect(node).not.toContain('coding-style/vue.md')
    expect(vue).toContain('coding-style/vue.md')
    expect(vue).not.toContain('coding-style/node.md')
  })

  it('always includes the coding-style entry point for edit-code, regardless of language', () => {
    expect(routeDocs([standards], { task: 'edit-code', repo: 'r' }).map((h) => h.path)).toContain(
      'coding-style/index.md',
    )
  })

  // The plan's "ranks a pk file whose repositories match the caller repo above one that does
  // not" is already **hollow** under the new "or" admission rule: the losing entry is never
  // admitted at all, the call comes back with only 1 hit, and what is asserted is admission
  // rather than order — which is precisely why the entire ordering dimension went unguarded.
  // Its ordering meaning has been folded into the cross-rank golden test above (which really
  // does have competitors, belonging to different ranks); its admission meaning is carried by
  // the pca/sampleapp query test below.

  it('accepts a longer namespace path over a registered id — group/pca/sampleapp hits pca/sampleapp', () => {
    // The only leniency that is kept: the requester carries **an extra namespace prefix** over
    // the registration, and the registration itself already comes with a namespace. Tighten
    // repoIdMatches to `a === b` and this one turns red.
    const namespaced: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: ['pca/sampleapp'] }],
    }
    const hits = routeDocs([namespaced], { task: 'deploy', repo: 'group/pca/sampleapp' })
    expect(hits).toEqual([
      {
        source: 'pk',
        path: 'x.md',
        why: "repo 'group/pca/sampleapp' registered under 'pca/sampleapp'",
      },
    ])
  })

  // The local deployment reads pk from the GitLab mirror (design 2026-10-08-kb-pk-from-gitlab), and
  // a station agent working on sampleapp asks with the project path GitLab gives it, mixed case and
  // under the mirror's `bitbucket/` group. pk's toc.json registers `ppa/sampleapp`. No repo-to-source
  // mapping is configured for this, so it rests entirely on this match.
  it('routes the GitLab mirror path bitbucket/PPA/sampleapp to the ppa/sampleapp registration', () => {
    const hits = routeDocs([pk], { task: 'deploy', repo: 'bitbucket/PPA/sampleapp' })
    expect(hits).toEqual([
      {
        source: 'pk',
        path: 'projects/sampleapp/sampleapp-vulnerabilities.md',
        why: "repo 'bitbucket/ppa/sampleapp' registered under 'ppa/sampleapp'",
      },
    ])
  })

  it('does not let a bare registration be claimed by any namespace — that would fabricate a registration', () => {
    // No suffix matching when the registration has no namespace. Let it through, and
    // 'attacker/sampleapp' gets a "registered under 'sampleapp'" — a fabricated audit statement, of
    // the same kind as a false substring match.
    const bare: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: ['sampleapp'] }],
    }
    expect(routeDocs([bare], { task: 'deploy', repo: 'attacker/sampleapp' })).toEqual([])
  })

  it('does not let an under-qualified request fan out across namespaces — sampleapp is not pca/sampleapp', () => {
    // The leniency in the opposite direction is not granted either: otherwise `why` would
    // state the namespace the caller never named.
    const namespaced: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: ['pca/sampleapp'] }],
    }
    expect(routeDocs([namespaced], { task: 'deploy', repo: 'sampleapp' })).toEqual([])
  })

  it('normalises BOTH sides of the repo claim — why echoes neither the caller nor the index raw', () => {
    // `why` is a model-visible field. Echoing back the caller's argument as it came in, or
    // hauling over the registration string from the index verbatim (the index comes from a
    // repository we clone, not one we wrote), both stuff unprocessed external text into an
    // audit statement. What is stated here has to be **the form that actually took part in the
    // comparison**, on both sides.
    const messy: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: ['  PCA/SampleApp  '] }],
    }
    const hits = routeDocs([messy], { task: 'deploy', repo: ' pca/SAMPLEAPP ' })
    expect(hits.map((h) => h.why)).toEqual([
      "repo 'pca/sampleapp' registered under 'pca/sampleapp'",
    ])
  })

  it('returns sampleapp docs for a query about pca/sampleapp — repo is a query parameter, not host-repo detection, so no plugin-style gate is copied', () => {
    // The plugin gates on the *host* repo it's running inside. routeDocs's `repo` is the
    // *queried* repo, supplied by the caller — so honouring it (rather than ignoring it) is
    // exactly what makes cross-project querying possible: ask about sampleapp, get sampleapp's docs,
    // regardless of what repo the caller's own workbench happens to be checked out in.
    const paths = routeDocs([pk], { task: 'docs', repo: 'pca/sampleapp' }).map((h) => h.path)
    expect(paths).toContain('projects/sampleapp/sampleapp-vulnerabilities.md')
  })

  it('does NOT return sampleapp docs for an unrelated query — repo narrows, it is not a wildcard', () => {
    // The guard the plan's version of this test omitted: asking about a repo that is neither
    // task-classified nor registered under any entry's `repositories` must not smuggle in
    // another project's docs. Cross-project querying means "ask, and get an answer" — not
    // "get everything regardless of what you asked."
    const paths = routeDocs([pk], { task: 'docs', repo: 'workbench-demo/ai-workbench' }).map(
      (h) => h.path,
    )
    expect(paths).not.toContain('projects/sampleapp/sampleapp-vulnerabilities.md')
  })

  it('does not treat an empty repo as a wildcard that registers every repo-scoped entry', () => {
    expect(routeDocs([pk], { task: 'docs', repo: '' })).toEqual([])
  })

  it('does not match blank against blank — the empty-id guard, pinned on its own', () => {
    // The test above checks that "an empty repo is not a wildcard", but it reaches that guard
    // **only** when the registration is non-empty; delete the guard and it stays green anyway.
    // The one behaviour the guard owns exclusively is the moment both sides normalise to empty:
    // a blank registration (repositories in the index holding an empty/blank string) meets an
    // empty repo, `a === b` holds, and out comes a fake registration reading
    // "repo '' registered under ' '". Note that the registration has to be **blank** rather
    // than an empty string for this to be visible: an empty string is swallowed by find()'s
    // truthy check — which is itself what this guard is backstopping.
    const blank: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: [' '] }],
    }
    expect(routeDocs([blank], { task: 'deploy', repo: '' })).toEqual([])
  })

  it('does not fabricate a repo match on a substring — only exact ids or namespace suffixes count', () => {
    const namespaced: RoutableSource = {
      id: 'pk',
      entries: [{ path: 'x.md', description: 'x', repositories: ['pca/web'] }],
    }
    expect(routeDocs([namespaced], { task: 'docs', repo: 'pca/sampleapp-legacy' })).toEqual([])
  })

  it('returns nothing (not an error) when no rule matches — caller reports matched:false', () => {
    expect(routeDocs([{ id: 'empty', entries: [] }], { task: 'deploy', repo: 'r' })).toEqual([])
  })

  it('never returns document bodies — pointers only (pk:research contract)', () => {
    for (const hit of routeDocs([standards, pk], { task: 'security', repo: 'r' })) {
      expect(Object.keys(hit).sort()).toEqual(['path', 'source', 'why'])
    }
  })

  it('has at least one pattern for every DocTask — a task with no patterns would silently match nothing', () => {
    for (const task of DOC_TASKS) {
      expect(TASK_PATTERNS[task]?.length).toBeGreaterThan(0)
    }
  })
})
