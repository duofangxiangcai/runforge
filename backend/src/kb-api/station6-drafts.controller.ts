import {
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { Access } from '../core/governance/access.decorator'
import type { AuthedRequest } from '../core/governance/auth.guard'
import { sessionInvalid } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { HumanOnly } from '../core/governance/human-approval.guard'
import type { Identity } from '../core/governance/identity'
import { ArtifactStore } from '../edges/sto/artifact.store'
import { LedgerStore } from '../edges/sto/ledger.store'
import { principalOf } from '../engine/hac/hac.controller'
import type { ActionResponse } from '../engine/hac/hac.types'
import { HumanActionsService } from '../engine/hac/human-actions.service'

// The governance verb per route, unchanged from the station-6 held-draft page (route census and the
// human-approval table name them). The writes are registered by KbApiModule.
export const STATION6_DRAFT_ACTIONS = {
  read: 'kb.station6.draft.read',
  confirm: 'kb.write.station6.confirm',
  discard: 'kb.write.station6.dispose',
  redraft: 'kb.write.station6.redraft',
} as const

// The docs station's PendingItems (PKD §5.8 `pendingItems`, Ledger `docs`) and its draft Artifact.
const DOCS_STATION = 'docs'
const DOC_CHANGE = 'pkd.doc-change@1'

const NOT_ADDRESSABLE =
  'No held station 6 draft can be addressed under this item and version. It may have been confirmed, ' +
  'discarded or redrafted already; the run detail page shows what station 6 recorded.'

interface ItemRow {
  id: string
  station: string
  run_id: string | null
  ticket_ref: string | null
  from_kind: string
  findings: Array<Record<string, unknown>>
  actions: string[]
  state: string
  version: number
  created_at: string
}

interface DocPage {
  page: string
  kind: string
  content: string
  base: string | null
  removedLines: number | null
}

/**
 * The held station 6 draft page over the generic PendingItem model (PI-7, K-381, K-382). A held draft
 * is a PendingItem of station `docs`, addressed `:chain/:id` = PendingItem id / version (the version
 * the page showed; a moved item is no longer addressable). Confirm, redraft and discard are the
 * PendingItem's declared actions, run through HAC (`pendingItem.act`): the admit pipeline decides
 * and records, ENG runs the actions' Effects (`write-wiki` + `record-confirm`, `request-redraft`,
 * `record-discard`). A principal acting through an agent run is refused on every route.
 */
@Controller('kb/station6/drafts')
export class Station6DraftsController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly governance: GovernanceService,
    private readonly artifacts: ArtifactStore,
    private readonly ledger: LedgerStore,
    private readonly actions: HumanActionsService,
  ) {}

  @Get()
  @Access('authenticated')
  async list(@Req() req: AuthedRequest, @Query('state') state?: string) {
    const identity = this.person(req, '*')
    return this.run(identity, STATION6_DRAFT_ACTIONS.read, '*', false, async () => {
      const { rows } = await this.pool.query<ItemRow>(
        `select id, station, run_id, ticket_ref, from_kind, findings, actions, state, version, created_at
           from pending_item where station = $1 and state = $2 order by created_at desc limit 200`,
        [DOCS_STATION, state && /^[a-z]+$/.test(state) ? state : 'open'],
      )
      return rows.map((r) => ({
        chain: r.id,
        draftId: String(r.version),
        workOrder: r.ticket_ref,
        fromKind: r.from_kind,
        actions: r.actions,
        createdAt: r.created_at,
      }))
    })
  }

  @Get(':chain/:id')
  @Access('authenticated')
  async view(@Req() req: AuthedRequest, @Param('chain') chain: string, @Param('id') id: string) {
    const target = targetOf(chain, id)
    const identity = this.person(req, `${chain}/${id}`)
    return this.run(identity, STATION6_DRAFT_ACTIONS.read, `${chain}/${id}`, false, async () =>
      this.viewOf(await this.item(target)),
    )
  }

  @Post(':chain/:id/confirm')
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  @HumanOnly('kb.write.station6.confirm')
  async confirm(@Req() req: AuthedRequest, @Param('chain') chain: string, @Param('id') id: string) {
    const target = targetOf(chain, id)
    const identity = this.person(req, `${chain}/${id}`)
    return this.run(identity, STATION6_DRAFT_ACTIONS.confirm, `${chain}/${id}`, true, async () => {
      const out = await this.act(req, await this.item(target), 'confirm')
      if (out.result === 'refused') {
        return out.kind === 'admitRule' || out.kind === 'actionNotAllowedHere'
          ? { kind: 'not-confirmable' as const, message: out.text }
          : { kind: 'refused' as const, refusal: { kind: out.kind }, message: out.text }
      }
      if (out.result === 'deferred')
        return { kind: 'refused' as const, refusal: { kind: 'deferredByHold' }, message: out.text }
      if (out.result === 'recorded')
        return {
          kind: 'refused' as const,
          refusal: { kind: 'quorum' },
          message: 'your confirmation is recorded; more signatures are needed',
        }
      const write = out.effects?.find((e) => e.effect === 'write-wiki')
      if (write?.outcome === 'refused')
        return {
          kind: 'refused' as const,
          refusal: { kind: 'write-refused' },
          message: write.text ?? 'the wiki refused the write',
        }
      if (write?.outcome === 'applied')
        return { kind: 'written' as const, commit: write.text ?? out.actionRecordId }
      return {
        kind: 'queued' as const,
        actionRecordId: out.actionRecordId,
        message: 'confirmed; the wiki write is queued and its outcome shows on the run page',
      }
    })
  }

  // The way out of a draft drafted on a wiki that moved: the docs session rewrites it against the
  // current wiki (Ledger `docs` entry `redraft-requested`, A-10) and the new draft is reviewed again.
  @Post(':chain/:id/redraft')
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  @HumanOnly('kb.write.station6.redraft')
  async redraft(@Req() req: AuthedRequest, @Param('chain') chain: string, @Param('id') id: string) {
    const target = targetOf(chain, id)
    const identity = this.person(req, `${chain}/${id}`)
    return this.run(identity, STATION6_DRAFT_ACTIONS.redraft, `${chain}/${id}`, true, async () => {
      const out = await this.act(req, await this.item(target), 'redraft')
      if (out.result !== 'applied')
        return {
          kind: 'conflicted' as const,
          message: 'text' in out ? out.text : 'more signatures are needed',
        }
      return {
        kind: 'requested' as const,
        actionRecordId: out.actionRecordId,
        message:
          'a redraft against the current wiki was requested; the new draft is reviewed again before it is held',
      }
    })
  }

  @Delete(':chain/:id')
  @Access('authenticated')
  @HumanOnly('kb.write.station6.dispose')
  async discard(@Req() req: AuthedRequest, @Param('chain') chain: string, @Param('id') id: string) {
    const target = targetOf(chain, id)
    const identity = this.person(req, `${chain}/${id}`)
    return this.run(identity, STATION6_DRAFT_ACTIONS.discard, `${chain}/${id}`, true, async () => {
      const out = await this.act(req, await this.item(target), 'discard')
      if (out.result !== 'applied')
        throw new ForbiddenException('text' in out ? out.text : 'the discard was not applied')
      return { discarded: true as const }
    })
  }

  // ------------------------------------------------------------------ helpers

  private person(req: AuthedRequest, target: string): Identity {
    const identity = req.identity
    if (!identity) throw sessionInvalid()
    if (identity.via === 'agent') {
      this.governance.denyWrite({
        actor: identity.username,
        action: STATION6_DRAFT_ACTIONS.read,
        target,
      })
      throw new ForbiddenException(
        'A held station 6 draft is handled by a person, not by an agent run.',
      )
    }
    return identity
  }

  private async item(t: { chain: string; version: number }): Promise<ItemRow> {
    const { rows } = await this.pool.query<ItemRow>(
      `select id, station, run_id, ticket_ref, from_kind, findings, actions, state, version, created_at
         from pending_item where id::text = $1`,
      [t.chain],
    )
    const r = rows[0]
    if (!r || r.station !== DOCS_STATION || r.state !== 'open' || r.version !== t.version)
      throw new NotFoundException(NOT_ADDRESSABLE)
    return r
  }

  private act(req: AuthedRequest, item: ItemRow, action: string): Promise<ActionResponse> {
    return this.actions.act(
      {
        action: 'pendingItem.act',
        target: { pendingItem: item.id, version: item.version },
        reason: `station 6 held draft: ${action}`,
        args: { action },
      },
      principalOf(req.identity),
      randomUUID(),
    )
  }

  private async viewOf(item: ItemRow) {
    const pages = item.run_id ? await this.draftPages(item.run_id) : []
    const docsLedger = item.ticket_ref
      ? await this.ledger.read('docs', { ticketRef: item.ticket_ref })
      : null
    const entries = docsLedger?.kind === 'content' ? docsLedger.entries : []
    const rejected = entries.some(
      (e) =>
        (e.payload as { entry?: string } | null)?.entry === 'review-rejected' &&
        e.state !== 'cleared',
    )
    const findings = Array.isArray(item.findings) ? item.findings : []
    const reviewFindings = findings.filter(
      (f) => f.gateKind === 'panel' || f.gateId === 'doc-review',
    )
    return {
      workOrder: item.ticket_ref,
      confirmable: item.actions.includes('confirm') && !rejected,
      draft: {
        chain: item.id,
        draftId: String(item.version),
        wiki: pages[0]?.page.split(':')[0] ?? '',
        pieces: pages.map((p) => ({
          path: p.page,
          kind: p.kind,
          content: p.content,
          removedLineCount: p.removedLines ?? -1,
        })),
        removedLines: [] as string[],
        reviewRounds: reviewFindings.length,
        ...(reviewFindings.length > 0
          ? {
              review: {
                kind: 'refused' as const,
                detail: reviewFindings.map((f) => String(f.title ?? f.detail ?? '')).join('\n'),
              },
            }
          : {}),
        checks: findings
          .filter((f) => !reviewFindings.includes(f))
          .map((f) => ({
            check: String(f.source ?? f.gateId ?? ''),
            page: String((f.locus as { path?: string } | undefined)?.path ?? ''),
            detail: String(f.detail ?? f.title ?? ''),
          })),
      },
      pendingItem: {
        id: item.id,
        version: item.version,
        fromKind: item.from_kind,
        actions: item.actions,
        createdAt: item.created_at,
      },
      ledger: entries,
    }
  }

  /** The newest doc-change the docs station produced for the Run (the draft the item holds). */
  private async draftPages(runId: string): Promise<DocPage[]> {
    const { rows } = await this.pool.query<{ id: string; sha256: string }>(
      `select id, sha256 from artifact where run_id = $1 and station = $2 and type = $3 and state = 'stored'
        order by created_at desc limit 1`,
      [runId, DOCS_STATION, DOC_CHANGE],
    )
    if (!rows[0]) return []
    const view = this.artifacts.artifactReadView(runId)
    const body = await view.readBody({ id: rows[0].id, hash: rows[0].sha256 })
    const value = body.kind === 'content' ? (body.value as { pages?: DocPage[] }) : null
    return Array.isArray(value?.pages) ? value.pages : []
  }

  private async run<T>(
    identity: Identity,
    action: string,
    target: string,
    write: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.governance.govern({ identity, action, target, write }, fn)
  }
}

function targetOf(chain: string, id: string): { chain: string; version: number } {
  if (typeof chain !== 'string' || chain.trim() === '')
    throw new BadRequestException('The item id in the path is blank.')
  const version = Number(id)
  if (!Number.isInteger(version) || version < 0)
    throw new BadRequestException('The draft id in the path is not a PendingItem version.')
  return { chain, version }
}
