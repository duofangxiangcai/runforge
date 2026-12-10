import { Logger } from '@nestjs/common'
import { GovernanceService } from './governance.service'
import { AuditStore } from '../audit/audit.store'
import type { Identity } from './identity'

describe('GovernanceService', () => {
  let audit: AuditStore
  let gov: GovernanceService
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

  beforeEach(() => {
    audit = new AuditStore()
    gov = new GovernanceService(audit)
  })

  it('allows whitelisted writes and denies the rest (incl. deletes)', () => {
    expect(gov.isWriteAllowed('relay.create')).toBe(true)
    expect(gov.isWriteAllowed('relay.delete')).toBe(false)
    expect(() => gov.assertWriteAllowed('relay.delete')).toThrow()
  })

  it('refuses to register a destructive write action', () => {
    expect(() => gov.registerWrite('object.delete')).toThrow()
    gov.registerWrite('object.create')
    expect(gov.isWriteAllowed('object.create')).toBe(true)
  })

  it('govern() runs the fn and records an ok audit entry', async () => {
    const result = await gov.govern({ identity: wang, action: 'kb.search', target: 'q1' }, () => 42)
    expect(result).toBe(42)
    const log = audit.list({ actor: 'wang' })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ action: 'kb.search', target: 'q1', outcome: 'ok' })
  })

  // A caller may describe the result on the ok row (UC-HARN-12 needs what a search returned). The
  // description is computed from the result after the call, and a description that fails costs the
  // row its detail, never the call its result.
  it('govern() records the detail okDetail derives from the result on the ok entry', async () => {
    await gov.govern(
      { identity: wang, action: 'kb.search', okDetail: (r) => ({ seen: r as number }) },
      () => 7,
    )
    expect(audit.list({ actor: 'wang' })[0]).toMatchObject({ outcome: 'ok', detail: { seen: 7 } })
  })

  it('govern() keeps the result and writes the ok entry when okDetail throws', async () => {
    const result = await gov.govern(
      {
        identity: wang,
        action: 'kb.search',
        okDetail: () => {
          throw new Error('bad detail')
        },
      },
      () => 7,
    )
    expect(result).toBe(7)
    const row = audit.list({ actor: 'wang' })[0]
    expect(row).toMatchObject({ outcome: 'ok' })
    expect(row.detail).toBeUndefined()
  })

  // A lost detail is a lost piece of evidence (an agent's search keeps its query and citations there),
  // so the loss is said in the log, naming the action and the error, rather than swallowed.
  it('govern() warns, naming the action and the error, when okDetail throws', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      await gov.govern(
        {
          identity: wang,
          action: 'kb.search',
          okDetail: () => {
            throw new TypeError('bad detail')
          },
        },
        () => 7,
      )
      const lines = warn.mock.calls.map((c) => String(c[0]))
      expect(lines).toContainEqual(expect.stringMatching(/kb\.search.*TypeError.*bad detail/))
    } finally {
      warn.mockRestore()
    }
  })

  it('govern() denies a non-whitelisted write, audits it, and throws', async () => {
    await expect(
      gov.govern({ identity: wang, action: 'relay.delete', write: true }, () => 1),
    ).rejects.toThrow()
    expect(audit.list().some((e) => e.outcome === 'denied')).toBe(true)
  })

  it('govern() stamps the connector axis by default and the agent axis + attribution when given', async () => {
    await gov.govern({ identity: wang, action: 'kb.search' }, () => 1)
    expect(audit.list({ axis: 'connector' })).toHaveLength(1)

    await gov.govern(
      {
        identity: { ...wang, via: 'agent' },
        action: 'mr.comment',
        write: true,
        axis: 'agent',
        attribution: { agent: 'reviewer', prompt: 'review', skills: ['mr-review'] },
      },
      () => 1,
    )
    const [agentEntry] = audit.list({ axis: 'agent' })
    expect(agentEntry.attribution).toMatchObject({ agent: 'reviewer', skills: ['mr-review'] })
  })

  it('govern() records an error audit when the fn throws', async () => {
    await expect(
      gov.govern({ identity: wang, action: 'kb.search' }, () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(audit.list().filter((e) => e.outcome === 'error')).toHaveLength(1)
  })

  // The wiring, not the helper. `audit-detail.spec.ts` already proves the sanitiser works; these
  // prove `govern` actually CALLS it — the envelope is the only choke point between an arbitrary
  // thrown message and a durable jsonb row that `GET /api/activity/record/:id` serves back. Deleting
  // the call site in `govern()` must break something, and this is that something.
  describe('govern() sanitises the thrown message before it reaches the audit row', () => {
    const detailOf = async (message: string): Promise<Record<string, unknown>> => {
      await gov
        .govern({ identity: wang, action: 'relay.update', target: 'WB-1042', write: true }, () => {
          throw new Error(message)
        })
        .catch(() => undefined)
      return audit.list()[0].detail as Record<string, unknown>
    }

    it('does not persist a credential carried in the message', async () => {
      const detail = await detailOf(
        'git clone failed: https://oauth2:glpat-AAAABBBBCCCCDDDDEEEE@gitlab.example.internal/x.git',
      )
      expect(detail.message).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
      expect(detail.message).toContain('[REDACTED]')
    })

    it('does not persist an email echoed back by the upstream system', async () => {
      const detail = await detailOf('ERPNext 417: ticket owned by zhang.wei@example.de')
      expect(detail.message).not.toContain('zhang.wei@example.de')
      expect(detail.message).toContain('[REDACTED-EMAIL]')
    })

    it('bounds an upstream document-body echo instead of persisting it whole', async () => {
      const raw = 'ERPNext 500: ' + 'customer record line; '.repeat(200)
      const detail = await detailOf(raw)
      expect(String(detail.message).length).toBeLessThan(raw.length)
      expect(detail.truncated).toBe(true)
      expect(detail.originalLength).toBe(raw.length)
    })

    it('stamps the error class so a redacted row is still classifiable', async () => {
      const detail = await detailOf('boom')
      expect(detail.errorClass).toBe('Error')
    })

    // Sanitising is not censoring. These two are verbatim copies of the refusals
    // `plugin-kb-cli-answer.service.ts` throws, which `kb.controller.spec.ts` asserts on through the
    // audit row — the cross-module contract this change must not silently break. Copies, so a
    // reworded refusal fails here loudly rather than in someone else's suite.
    it.each([
      'kb.ask: unknown plugin KB "nope" (CLI mode is available for: pk)',
      'kb.ask: cliMode was requested without a "kb" — CLI mode answers from ONE plugin KB\'s own ' +
        'repository, so there is no default to fall back to (CLI mode is available for: pk)',
    ])('leaves an authored refusal intact: %s', async (raw) => {
      const detail = await detailOf(raw)
      expect(detail.message).toBe(raw)
      expect(detail.truncated).toBeUndefined()
    })

    it('still re-throws the untouched original to the caller that made the call', async () => {
      const raw = 'ERPNext 417: ticket owned by zhang.wei@example.de'
      await expect(
        gov.govern({ identity: wang, action: 'kb.search' }, () => {
          throw new Error(raw)
        }),
      ).rejects.toThrow(raw)
    })
  })

  // The destructive-write invariant, tested from both sides. `registerWrite` is the ONLY structural
  // enforcement of the sentence the class comment and the `assertWriteAllowed` message both assert
  // ("deletes are never permitted — retirement is a soft-cancel write"), so a spelling it misses is
  // a silent grant: the action lands on the allow-list and `govern({ write: true })` waves it
  // through for good.
  describe('registerWrite refuses a destructive action however it is spelled', () => {
    // Every spelling the old final-segment, case-sensitive pattern let through, plus the rest of the
    // destructive verb family. A test that only asserted `object.delete` would have passed before
    // the fix, which is why this reads as an attack list.
    it.each([
      // The canonical shapes the old pattern did catch — kept so a future narrowing is caught too.
      'object.delete',
      'object.remove',
      'object.destroy',
      'delete',
      // Not the final segment.
      'relay.deleteAll',
      'relay.delete.all',
      'relay.remove.member',
      'kb.destroy.index',
      // Case.
      'Relay.Delete',
      'RELAY.DELETE',
      'relay.DeStRoY',
      // Not a dot boundary.
      'relay.delete-all',
      'relay.delete_all',
      'kb.hardDelete',
      'kb.softRemove',
      // The rest of the family. `relay.purge` is the example the scan report itself listed and its
      // own suggested pattern did not match.
      'relay.purge',
      'index.purgeAll',
      'table.drop',
      'db.truncate',
      'store.wipe',
      'workspace.erase',
      'branch.prune',
    ])('refuses %s', (action) => {
      expect(() => gov.registerWrite(action)).toThrow(/destructive/i)
      expect(gov.isWriteAllowed(action)).toBe(false)
    })

    // The other half, and the one that matters at boot: `registerWrite` THROWS, and it is called
    // from a dozen `onApplicationBootstrap` hooks plus `ToolGatewayService.register` for every
    // `kind: 'write'` tool. A pattern that rejects a real action is not a tightened invariant, it is
    // an application that does not start. This is the enumeration of everything registered today —
    // if a module adds a write action, add it here.
    const REGISTERED_TODAY = [
      // governance.service.ts — the built-in allow-list seed.
      'relay.create',
      'relay.update',
      'relay.advance',
      'mr.comment',
      // projects.controller.ts
      'project.create',
      'project.update',
      'project.archive',
      'project.member.add',
      'project.member.revoke',
      'project.copy',
      // author-coverage/author-coverage.module.ts
      'ai_ops.coverage.refresh',
      // workflow/workflow.module.ts
      'workflow.reconcile',
      'workflow.jobrun.handoff.write',
      'workflow.pipeline.limits.update',
      'forge.binding.write',
      'forge.binding.deactivate',
      'forge.interface.write',
      'forge.binding.import',
      'forge.binding.repin',
      'project.settings.write',
      'project.repository.write',
      'project.repository.detach',
      'project.line.write',
      'project.line.retire',
      'project.dependency-scan.start',
      'project.dependency-scan.cancel',
      // terminal/terminal.module.ts
      'terminal.profile.create',
      'terminal.profile.update',
      'terminal.credential.store',
      // relay/relay.module.ts
      'relay.ticket.create',
      'relay.ticket.update',
      'relay.ticket.transition',
      'relay.ticket.status',
      'relay.thread.post',
      'relay.thread.attach',
      'relay.ticket.attach',
      'relay.ticket.assign',
      // handoff/digest-builder.service.ts
      'handoff.digest.build',
      'handoff.note.create',
      // auth/account-admin.controller.ts
      'auth.group-role.upsert',
      'auth.group-role.clear',
      // connector-credentials/connector-credentials.module.ts
      'connector.credential.store',
      'connector.oauth.connect',
      // integration-settings-api/integration-settings.service.ts
      'integration.setting.write',
      // eval/eval.module.ts
      'eval.run.start',
      'eval.grade.record',
      'eval.candidate.update',
      // doc-agent-api/doc-agent-api.module.ts (DOC_AGENT_ACTIONS)
      'docs.agent.request',
      'docs.agent.answer',
      'docs.agent.feedback',
      'docs.agent.authorize',
      'docs.agent.cancel',
      'docs.agent.sweep',
      // requirement/requirement.controller.ts
      'requirement.session.create',
      'requirement.session.start',
      'requirement.session.answer',
      'requirement.session.decompose',
      'requirement.session.retract',
      'requirement.session.repo.add',
      'requirement.session.repo.detach',
      'requirement.session.attachment.add',
      'requirement.session.attachment.detach',
      // harness/harness.module.ts
      'harness.publish',
      'harness.attempt.manual.complete',
      'harness.claim.release',
      'harness.claim.revoke',
      // users/users.controller.ts
      'users.create',
      'users.update',
      'users.archive',
      // handoff/handoff-entry.controller.ts
      'handoff.entry.create',
      'handoff.entry.update',
      'handoff.entry.retract',
      // kb-api/kb-api.module.ts (kb.refresh + KB_WRITE_ACTIONS)
      'kb.refresh',
      'kb.write.chain',
      'kb.write.draft',
      'kb.write.feedback',
      'kb.write.authorize',
      'kb.write.confirm',
      'kb.write.refresh',
      'kb.write.dispose',
      // kb-api/station6-drafts.controller.ts (STATION6_DRAFT_ACTIONS, registered by kb-api/kb-api.module.ts)
      'kb.write.station6.confirm',
      'kb.write.station6.dispose',
      // gateway/tool-gateway.service.ts — `registerWrite(tool.action)` for every `kind: 'write'`
      // tool in the assembled toolset (mock-toolset.ts, erpnext-relay-connector.ts,
      // docs-agent-toolset.ts). The relay/mr ones repeat the seed above; `thread.post` does not.
      'thread.post',
    ]

    // The other direction the word list has to get right. The first version of this guard matched
    // SUBSTRINGS, which refused every one of these — none of them is a destructive action, and a
    // guard that throws at `onApplicationBootstrap` cannot afford to be approximate about what it
    // refuses. Matching whole words costs nothing on the attack list above and buys all of these.
    it.each([
      'airdrop.send',
      'dropdown.open',
      'backdrop.set',
      'droplet.create',
      'removeable.list',
      'destroyer.read',
      'eraser.order',
      'prunella.read',
      'wiped.count',
      // Restoring is not destroying, and the two words are not the same word.
      'file.undelete',
      'file.undeleteAll',
    ])('accepts %s, which merely contains the letters of a destructive verb', (action) => {
      expect(() => gov.registerWrite(action)).not.toThrow()
      expect(gov.isWriteAllowed(action)).toBe(true)
    })

    // Fix round 2, finding 1. "Restoring is not destroying" has to hold for EVERY spelling of the
    // restore, or the principle is decoration. It did not: `file.undelete` was accepted while
    // `file.unDelete`, `file.un-delete` and `file.un_delete` were a hard boot failure, because the
    // camel hump and the separators split `un` off the verb and the verb then matched on its own.
    // Which of four equivalent spellings the author reached for decided whether the service starts.
    it.each([
      'file.unDelete',
      'file.UnDelete',
      'file.un-delete',
      'file.un_delete',
      'file.un-Delete',
      'file.unDeleteAll',
      'workspace.unWipe',
      'index.un-prune',
      'draft.un_remove',
      // The four that already worked, kept beside them so the set cannot drift apart again.
      'file.undelete',
      'file.UNDELETE',
      'file.undeleteAll',
      'file.unremove',
    ])('accepts the negated verb in %s, however it is spelled', (action) => {
      expect(() => gov.registerWrite(action)).not.toThrow()
      expect(gov.isWriteAllowed(action)).toBe(true)
    })

    // The negation is `un` and only `un`, immediately before the verb. A word that merely STARTS
    // with those two letters negates nothing — otherwise the guard would be talked out of its own
    // job by any prefix at all.
    it.each([
      'file.under.delete',
      'file.underDelete',
      'relay.unrelated.delete',
      'relay.unrelatedDelete',
      'relay.uniform.purge',
      'un.relay.delete',
    ])('still refuses %s, where un is not the word before the verb', (action) => {
      expect(() => gov.registerWrite(action)).toThrow(/destructive/i)
      expect(gov.isWriteAllowed(action)).toBe(false)
    })

    // The sharp edge of word-matching, pinned so nobody discovers it at boot: `drop` is a word in
    // this name whatever the card board makes of it. The comment on DESTRUCTIVE_VERBS says so.
    it('refuses board.card.drop, because drop is a whole word there', () => {
      expect(() => gov.registerWrite('board.card.drop')).toThrow(/destructive/i)
    })

    it.each(REGISTERED_TODAY)('still accepts the registered action %s', (action) => {
      expect(() => gov.registerWrite(action)).not.toThrow()
      expect(gov.isWriteAllowed(action)).toBe(true)
    })

    it('accepts the whole bootstrap set in one call, the way the modules register it', () => {
      expect(() => gov.registerWrite(...REGISTERED_TODAY)).not.toThrow()
    })
  })
})

// An audit failure is logged and never replaces the outcome of the call it describes.
describe('GovernanceService when the audit append throws', () => {
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
  let audit: AuditStore
  let gov: GovernanceService

  beforeEach(() => {
    audit = new AuditStore()
    gov = new GovernanceService(audit)
    jest.spyOn(audit, 'append').mockImplementation(() => {
      throw new Error('audit store down')
    })
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  it('still re-throws the error the call itself raised', async () => {
    await expect(
      gov.govern({ identity: wang, action: 'kb.search' }, () => {
        throw new Error('the caller error')
      }),
    ).rejects.toThrow('the caller error')
  })

  it('still returns the result of a call that already ran', async () => {
    let runs = 0
    const result = await gov.govern({ identity: wang, action: 'relay.create', write: true }, () => {
      runs++
      return 'done'
    })
    expect({ result, runs }).toEqual({ result: 'done', runs: 1 })
  })

  it('still refuses a write that is not allowed, with the refusal and not the audit error', async () => {
    await expect(
      gov.govern({ identity: wang, action: 'relay.unlisted', write: true }, () => 1),
    ).rejects.toThrow('Write action not permitted: relay.unlisted')
  })

  it('logs the lost row', async () => {
    await gov.govern({ identity: wang, action: 'kb.search' }, () => 1)
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      expect.stringContaining('An audit row could not be written'),
    )
  })
})

describe('GovernanceService.denyWrite', () => {
  it('defaults to a connector row without run linkage, as before', () => {
    const audit = new AuditStore()
    new GovernanceService(audit).denyWrite({ actor: 'anonymous', action: 'users.create' })
    expect(audit.list({ action: 'users.create' })[0]).toMatchObject({
      actor: 'anonymous',
      outcome: 'denied',
      axis: 'connector',
      runId: undefined,
    })
  })

  it('carries the run, axis and attribution of an agent-driven refusal', () => {
    const audit = new AuditStore()
    const attribution = { agent: 'kb-agent', prompt: 'kb.answer', skills: [] }
    new GovernanceService(audit).denyWrite({
      actor: 'wang',
      action: 'relay.update',
      target: 'T-1',
      runId: 'run-7',
      axis: 'agent',
      attribution,
    })
    expect(audit.list({ runId: 'run-7' })[0]).toMatchObject({
      actor: 'wang',
      action: 'relay.update',
      outcome: 'denied',
      axis: 'agent',
      attribution,
    })
  })
})
