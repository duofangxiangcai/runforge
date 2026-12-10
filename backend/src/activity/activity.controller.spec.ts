import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import type { AuditInput } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ActivityController } from './activity.controller'

const FROM = '2026-01-01T00:00:00.000Z' // a wide lower bound so the seeded fixture is in-window

describe('ActivityController (read-only BFF — authenticated, governed, role-scoped)', () => {
  let controller: ActivityController
  let audit: AuditStore

  function seed(input: AuditInput) {
    audit.append(input)
  }

  beforeEach(() => {
    audit = new AuditStore()
    const auth = new AuthService()
    auth.register('tok-admin', { username: 'admin', role: 'Admin', side: 'DE' })
    auth.register('tok-dev', { username: 'wang', role: 'CN Developer', side: 'CN' })
    controller = new ActivityController(auth, new GovernanceService(audit), audit)

    seed({
      action: 'agent.run',
      axis: 'agent',
      actor: 'becker',
      at: '2026-06-05T05:00:00.000Z',
      runId: 'run-9',
      outcome: 'ok',
      attribution: { agent: 'mr-reviewer', prompt: 'review', skills: [] },
    })
    seed({
      action: 'mr.comment',
      axis: 'agent',
      actor: 'becker',
      at: '2026-06-05T05:01:00.000Z',
      runId: 'run-9',
      target: 'gitlab:mr/42',
      outcome: 'ok',
    })
    seed({
      action: 'erpnext.relay.advance',
      axis: 'connector',
      actor: 'becker',
      at: '2026-06-05T05:02:00.000Z',
      runId: 'run-9',
      target: 'erpnext:RELAY-7',
      outcome: 'ok',
    })
    seed({
      action: 'erpnext.relay.delete',
      axis: 'agent',
      actor: 'wang',
      at: '2026-06-05T04:00:00.000Z',
      runId: 'run-8',
      outcome: 'denied',
    })
    seed({
      action: 'kb.search',
      axis: 'connector',
      actor: 'wang',
      at: '2026-06-05T03:00:00.000Z',
      outcome: 'ok',
    })
  })

  it('rejects unauthenticated reads (401 before any work)', () => {
    expect(() =>
      controller.records(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        FROM,
        undefined,
        undefined,
        undefined,
        undefined,
      ),
    ).toThrow(UnauthorizedException)
    expect(() => controller.trace('run-9', undefined)).toThrow(UnauthorizedException)
    expect(() => controller.record('aud-1', undefined)).toThrow(UnauthorizedException)
  })

  it('serves the full reverse-chronological timeline to the Admin role', async () => {
    const page = await controller.records(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      FROM,
      undefined,
      undefined,
      undefined,
      'Bearer tok-admin',
    )
    expect(page.records.map((r) => r.id)).toEqual(['aud-3', 'aud-2', 'aud-1', 'aud-4', 'aud-5'])
    expect(page.records[0].crossLink?.kind).toBe('ticket')
  })

  it('scopes a non-privileged role to its own activity (server-side, not a v-if)', async () => {
    const page = await controller.records(
      undefined,
      'becker',
      undefined,
      undefined,
      undefined,
      undefined,
      FROM,
      undefined,
      undefined,
      undefined,
      'Bearer tok-dev',
    )
    // even with ?actor=becker, the dev sees only its own records
    expect(page.records.every((r) => r.actor === 'wang')).toBe(true)
    expect(page.records.map((r) => r.id).sort()).toEqual(['aud-4', 'aud-5'])
  })

  it('forwards runId into the query it passes to queryRecords', async () => {
    const page = await controller.records(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'run-9',
      FROM,
      undefined,
      undefined,
      undefined,
      'Bearer tok-admin',
    )
    expect(page.records.map((r) => r.id).sort()).toEqual(['aud-1', 'aud-2', 'aud-3'])
  })

  // records() with only the parameters a test cares about; the rest stay absent.
  function recordsWith(p: { axis?: string; outcome?: string; from?: string; to?: string }) {
    return controller.records(
      p.axis,
      undefined,
      undefined,
      p.outcome,
      undefined,
      undefined,
      p.from,
      p.to,
      undefined,
      undefined,
      'Bearer tok-admin',
    )
  }

  it('refuses an unknown axis or outcome instead of silently dropping the filter', () => {
    expect(() => recordsWith({ axis: 'bogus', from: FROM })).toThrow(BadRequestException)
    expect(() => recordsWith({ outcome: 'bogus', from: FROM })).toThrow(BadRequestException)
  })

  it('treats a blank axis or outcome as absent', async () => {
    const page = await recordsWith({ axis: '', outcome: ' ', from: FROM })
    expect(page.records).toHaveLength(5)
  })

  it('keeps the default window for a blank from, and ignores a blank to', async () => {
    // every seeded row is months old, outside the default 7-day window; each read is audited too,
    // hence the filter on the second page
    expect((await recordsWith({ from: '' })).records).toEqual([])
    const page = await recordsWith({ from: FROM, to: '' })
    expect(page.records.filter((r) => r.action !== 'activity.records.read')).toHaveLength(5)
  })

  it('audits every read through the governance envelope', async () => {
    await controller.records(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      FROM,
      undefined,
      undefined,
      undefined,
      'Bearer tok-admin',
    )
    const e = audit.list({ action: 'activity.records.read' })[0]
    expect(e.actor).toBe('admin')
    expect(e.outcome).toBe('ok')
  })

  it('expands a run into the writes it caused, by correlationId', async () => {
    const trace = await controller.trace('run-9', 'Bearer tok-admin')
    expect(trace.run?.attribution?.agent).toBe('mr-reviewer')
    expect(trace.records.map((r) => r.id)).toEqual(['aud-1', 'aud-2', 'aud-3'])
  })

  it('scopes a trace to the caller for a non-privileged role', async () => {
    const trace = await controller.trace('run-9', 'Bearer tok-dev')
    expect(trace.records).toEqual([]) // run-9 is all becker's; the dev sees none of it
  })

  it('returns a single record detail; 404 unknown, 403 when scoped to another principal', async () => {
    const rec = await controller.record('aud-4', 'Bearer tok-dev')
    expect(rec.outcome).toBe('denied')
    await expect(controller.record('nope', 'Bearer tok-admin')).rejects.toThrow(NotFoundException)
    await expect(controller.record('aud-1', 'Bearer tok-dev')).rejects.toThrow(ForbiddenException)
  })
})
