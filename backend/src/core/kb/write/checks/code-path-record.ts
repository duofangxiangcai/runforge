import { repositoriesOf, repositoryNameOf } from '../../../docs/agent/repositories'
import { parseFrontMatter } from '../../front-matter'
import type { ParsedPage } from '../../front-matter'
import { owesCodePathRecord } from '../layer'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The code-path-record check of `UC-KNOW-22` (D3): "Each page records which code paths it describes.
// Every write path to L2, L3 and L5 owes that record. The write paths are the draft chain and station
// 6, so station 6 is the second path that owes the annotation. The absence of the record is one of the
// event checks. Without the record the drift job returns almost nothing, and the empty list reads as
// no drift." (know-knowledge-and-context-architecture.md:646-649).
//
// That last sentence is why this check exists at all, and it is worth stating where the code is: the
// failure it prevents is not a missing field, it is a drift job that answers "no drift" because it was
// never told where to look. A page without the record is invisible to the sensor rather than visibly
// broken, so nothing downstream reports it and the gate is the only place it can be caught.
//
// Two of the use-case's scenarios land on this function directly. "The draft chain blocks a draft that
// fails a mechanical check" (:658-662) is what the caller does with a non-empty result, and "A page
// without its code-path record is reported and not exempt" (:670-674) is the event backstop running
// the same function over what landed. One function for both, which is the point of `run-checks.ts`.
//
// The file holds TWO checks, and the line between them is what a finding costs. `checkCodePathRecord`
// answers whether the record is there and readable, which the page's own text settles, and every
// finding it returns blocks a write. `checkRecordedRepositories` answers whether the recorded
// repository is one this deployment reads, which the page cannot settle, and it only reports. The
// second one used to be part of the first and it turned a true record into a false one, which is the
// argument written out at that function.

// The one answer to "does this page owe a code-path record at all", asked by both checks in this
// file. One answer rather than two, because the two checks read the same record: a page exempt from
// the refusal and not from the remark would carry a report nobody is allowed to answer, which is the
// permanently non-empty list the exemptions below exist to prevent.
function owesRecord(page: CorpusPage, parsed: ParsedPage): boolean {
  // L1 owes nothing: the corpus names L2, L3 and L5 and stops there, so a global memory page is out
  // of scope. This is a reading of a list rather than an inference (plan decision 5), which is why
  // the set lives in `RECORD_OWING_LAYERS` and is asked via `owesCodePathRecord` instead of being
  // derived from the forced layers of `UC-KNOW-12`: the two sets overlap and are not each other's
  // complement.
  if (!owesCodePathRecord(page.layer)) {
    return false
  }

  // **The one assumption in D3 that plan decision 5 flags for review**: a mirrored page owes no
  // record either, and the corpus does not say so anywhere. The argument is `UC-KNOW-7`: a mirrored
  // page is machine-owned and "the documentation agent may not edit it" (:170-174), so demanding a
  // record from it would produce a permanent finding nobody is allowed to fix, which is the same
  // failure the guideline exemption in that use-case exists to prevent. A MIGRATED page is not
  // exempt: it belongs to the wiki now (:145-146), so it is ours to edit and it owes the record.
  //
  // The exemption reads the PARSED fact, never the page text, and that is load-bearing rather than
  // incidental: an unparseable block that contains the word `mirrored` yields no fact at all, so it
  // falls through to the findings instead of exempting itself. A page must not be able to buy its
  // way out of a check by breaking the block that declares the check's own input.
  if (parsed.facts.copyState === 'mirrored') {
    return false
  }

  // **The third state, and the argument it has to answer.** The design record of this package
  // states the gap and the reason it was left open: "a page that describes no code path has no way
  // to say so ... inventing one here would hand every page a way to opt out of the check by
  // declaring emptiness" (`docs/superpowers/specs/2026-09-09-kb-write-gate-design.md:322-332`).
  // The first half is real and it made an on-call rotation, a glossary and a decision list
  // permanently unwritable: every ordinary page is L5, L5 owes the record, and `parseFrontMatter`
  // folded an empty list into an absent one, so such a page could never produce a clean draft at
  // all.
  //
  // What answers the second half is that `code-paths: none` is a DECLARATION and not an emptiness.
  // The three differences are the whole of the argument:
  //
  //   * It is written in the page, so it appears in the diff a person confirms and in the text the
  //     doc-review agent reads. An opt-out somebody has to write down and defend is not the silent
  //     one the record warns about; an absent record is exactly the silent one, and that is the
  //     state this replaces for these pages.
  //   * The drift job can tell the two apart. The failure this check exists for is a drift job
  //     answering "no drift" because nobody told it where to look (see the header). A page that
  //     says "there is no code to look at" HAS told it, and `facts.describesNoCode` is the field it
  //     selects on.
  //   * It is read from the PARSED fact, exactly like the mirrored exemption above and for the
  //     same reason: a block that breaks around the word yields no fact and falls through to the
  //     findings, so no page buys its way out by breaking its own declaration.
  if (parsed.facts.describesNoCode) {
    return false
  }

  return true
}

/**
 * Flags every drafted page that owes a code-path record and does not carry a readable one. Pure: it
 * reads the page's own front matter, so it needs neither the store nor the workspace.
 *
 * **Every finding in here REFUSES a draft**, because the gate stops at the first one it is handed
 * (`write-gate.ts:113`) and the documentation agent spends a repair round on each. So only what the
 * page's own text settles belongs here. The repository half of the record is judged by
 * `checkRecordedRepositories` below, which reports and refuses nothing.
 *
 * The order is fixed and part of the contract: drafted page order, and within one page the unreadable
 * finding before the absent one, because a broken record is the reason a record can look missing.
 */
export function checkCodePathRecord(drafted: CorpusPage[]): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []
  for (const page of drafted) {
    const parsed = parseFrontMatter(page.content)

    if (!owesRecord(page, parsed)) {
      continue
    }

    // Absent and unreadable are DIFFERENT facts about a page and they send its author to different
    // fixes, so they are two findings and neither is folded into the other. This one fires whenever
    // any part of the block failed to read, including when the `code-paths` list itself parsed
    // perfectly: `parseFrontMatter` reports one flag for the whole block, and the part that broke may
    // well be the `copy-state` above, which is exactly the case where a collapsed check would let a
    // page read as complete while its exemption is unreadable.
    if (parsed.malformed) {
      findings.push({
        check: 'code-path-record',
        page: page.path,
        // It names the ACTION, and a different one from the absent case below: the block is there
        // and does not parse, so it is repaired rather than added. The key is named anyway,
        // because a reader repairing the block still has to know what belongs in it, and the
        // finding is the only place they are told.
        // No full stop at the end, like every other finding detail here: the gate folds a detail
        // into a sentence of its own (`write-gate.ts`'s `renderRefusal`), and a detail that ends
        // in one puts a stop in the middle of that sentence.
        detail:
          `${page.layer} owes a code-path record and the record is not readable: the YAML front ` +
          'matter block at the top of the page does not parse, so correct it and give it a ' +
          '"code-paths:" key holding one "repo:glob" entry per code path this page describes',
      })
    }

    // `parseFrontMatter` already folds "no front matter", "no `code-paths` key" and "a list that
    // yielded no readable entry" into an absent `codePaths`, so there is one condition here rather
    // than three. The length guard is belt and braces against a future parser that returns `[]`.
    if (!parsed.facts.codePaths || parsed.facts.codePaths.length === 0) {
      findings.push({
        check: 'code-path-record',
        page: page.path,
        // **This is the first refusal an ordinary wiki page produces**, so it is the sentence most
        // readers of this package ever see, and it used to stop at "the record is absent": it
        // named neither where the record goes, nor the key, nor what one entry looks like. A
        // reader who has never written the record had nowhere to go from it, and the drift job
        // this check exists for stays blind until somebody does write it.
        //
        // The example is a real one rather than a placeholder, because the entry form is the part
        // that cannot be guessed from the key name alone.
        detail:
          `${page.layer} owes a code-path record and the record is absent: add a YAML front ` +
          'matter block at the top of the page with a "code-paths:" key holding one "repo:glob" ' +
          'entry per code path this page describes, for example "backend:src/core/kb/**", or ' +
          'write "code-paths: none" when this page describes no code at all',
      })
    }
  }
  return findings
}

/**
 * Reports every recorded repository that none of the configured roots answers to.
 *
 * **A REMARK AND NEVER A REFUSAL, which is why it is a second function rather than a branch of the
 * one above.** `MechanicalFinding` carries no severity and the gate refuses on the first finding it
 * is handed, so the only way to say "report this, do not block on it" is to keep it out of the list
 * the gate reads. `runMechanicalChecks` returns the blocking set and `runReportOnlyChecks` returns
 * this one, both in `checks/run-checks.ts`, so a call site picks a list instead of assembling one.
 *
 * MEASURED on 2026-09-17, and it is why the refusal had to go. A page recorded the repository
 * `global-config`, which exists at `https://bitbucket.example.com/scm/PSA/global-config.git` and is not
 * one this deployment reads. The refusal sent the author back, and the repair round rewrote the
 * record to `ai-workbench:src/**`, a repository the harness happens to know and the page does not
 * describe. A true record became a false one, and this check caused it.
 *
 * The knowledge base documents systems that do not live in this deployment's estate, so a name no
 * root answers to is OFTEN THE TRUTHFUL ONE. Nothing in the page tells the two cases apart: the
 * fabricated `example-workbench` this check was written for and the honest `global-config` are the same
 * string to a pure function, and the path half inside a repository the deployment DOES hold is the
 * invention worth refusing, which no check here can see without reading that repository. So what is
 * left is worth reporting to a person and is not worth a round of authoring, because the round buys
 * a name that resolves rather than a name that is true.
 *
 * `codeRoots` is the configured `CODE_SEARCH_ROOTS` of this deployment, and an empty list reports
 * nothing: that is what an unset `CODE_SEARCH_ROOTS` parses to (`kb/answer/code-search-config.ts`),
 * and a deployment configured with no root knows no repository rather than knowing that every
 * recorded one is wrong.
 *
 * The order is drafted page order, and within one page the order the page records its entries.
 */
export function checkRecordedRepositories(
  drafted: CorpusPage[],
  codeRoots: readonly string[] = [],
): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []
  if (codeRoots.length === 0) {
    return findings
  }
  for (const page of drafted) {
    const parsed = parseFrontMatter(page.content)
    // The same pages the refusing check judges, and a record that is actually there: an absent or
    // unreadable record is reported by that check, and reporting it twice would send one reader to
    // two places for one page.
    const recorded = parsed.facts.codePaths
    if (!owesRecord(page, parsed) || !recorded) {
      continue
    }

    // `repositoriesOf` is asked rather than a fold written here, for the reason that file states: it
    // is the ONE map between the repository names a page writes and the directories a deployment
    // reads, and a second answer here would disagree with the analysis the moment either changes.
    // It is an import from `docs/agent` into `kb/write`, which is the direction
    // `write-gate.service.ts` already takes for `docs/review/auto-approve`; the module it reaches
    // imports one type from `kb` and no value, so nothing here becomes circular.
    for (const repo of repositoriesOf(recorded, codeRoots).unresolved) {
      findings.push({
        check: 'code-path-record',
        page: page.path,
        // It names the repositories that DO resolve, because a wrong name is usually one of them
        // spelled another way: the measured invention was a product name ("example-workbench") standing
        // in for the checkout ("ai-workbench"). And it says in the same breath that keeping the name
        // can be the right answer, because the reader of this line is the person who would otherwise
        // ask the author to change it.
        //
        // Several sentences, unlike the details above: those are folded into one refusal sentence by
        // `write-gate.ts`'s `renderRefusal`, and this one never reaches a refusal.
        detail:
          `${page.layer} records a code path in "${repo}", which is not a repository this ` +
          `deployment reads: the repositories it reads are ${knownNames(codeRoots)}. That is not ` +
          'wrong by itself, because this knowledge base documents systems this deployment does not ' +
          'hold. Correct the name only when the repository is one of those spelled another way',
      })
    }
  }
  return findings
}

// The repository names behind the configured roots, deduped and in configuration order, rendered
// for a person to read. Quoted one by one rather than joined raw, because a name can hold a space
// and an unquoted list would then read as one more name than it holds.
function knownNames(codeRoots: readonly string[]): string {
  const names: string[] = []
  for (const root of codeRoots) {
    const name = repositoryNameOf(root)
    if (name !== '' && !names.includes(name)) {
      names.push(name)
    }
  }
  return names.map((name) => `"${name}"`).join(', ')
}
