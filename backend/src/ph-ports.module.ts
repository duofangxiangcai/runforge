import { Global, Module } from '@nestjs/common'
import {
  DEPLOY_OBSERVATION_PORT,
  type DeployObservationPort,
} from './edges/ext/ports/deploy/deploy-observation.port'
import { ExtPortsModule } from './edges/ext/ports/ext-ports.module'
import { GIT_HOST_PORT, type GitHostPort } from './edges/ext/ports/gitlab/git-host.port'
import { NOTIFY_PORT, type NotifyPort } from './edges/ext/ports/notify/notify.port'
import { TICKET_PORT, type TicketPort } from './edges/ext/ports/ticket/ticket.port'
import { WIKI_PORT, type WikiPort } from './edges/ext/ports/wiki/wiki.port'
import {
  CONFIG_REPO_PORT,
  type ConfigRepoPort,
} from './edges/ext/ports/config-repo/config-repo.port'
import { CI_CAUSE_SOURCE, type CiCauseSource } from './edges/ext/ports/ci-cause/ci-cause.source'
import { MGW_USAGE_READ, type UsageReadPort } from './runtime/mgw/mgw.types'
import { PH_PORTS, type PortHandles } from './visit/ph'

// Composition root for PH's port handles (PH_PORTS): the EXT ports plus MGW's usage.read, handed by
// PH to Sources and Effectors. Wiring, not a component call, so it lives beside app.module (FF-10:
// no component reaches MGW or the other way round through it). Effectors see only the write methods
// (EXT §2.5); every other method of an adapter stays hidden.
// Typed by the port interface: a renamed or removed method is a tsc error here, never a silently missing handle.
const m = <P>(
  name: keyof PortHandles,
  token: symbol,
  methods: Array<keyof P & string>,
): [keyof PortHandles, symbol, string[]] => [name, token, methods]
const PORT_METHODS: Array<[keyof PortHandles, symbol, string[]]> = [
  m<GitHostPort>('gitHost.read', GIT_HOST_PORT, [
    'readMr',
    'listMrs',
    'readPipelines',
    'readJobs',
    'readApprovals',
    'readBranch',
    'readFile',
    'compare',
    'discoverRepoCandidates',
    'readMrActivity',
    'readProtectedBranch',
    'listTree',
  ]),
  m<GitHostPort>('gitHost.write', GIT_HOST_PORT, [
    'publishMr',
    'undraft',
    'merge',
    'comment',
    'retryJob',
    'closeMr',
    'updateMr',
    'confirm',
  ]),
  m<GitHostPort>('gitHost.git', GIT_HOST_PORT, ['pushNormalised', 'commitFiles', 'confirm']),
  m<TicketPort>('ticket.read', TICKET_PORT, [
    'listIntake',
    'intakeSources',
    'readTicket',
    'probeDeleted',
    'assist',
    'readAmendments',
    'readClarificationAnswers',
  ]),
  m<TicketPort>('ticket.write', TICKET_PORT, ['projectStatus', 'comment', 'create', 'confirm']),
  m<WikiPort>('wiki.read', WIKI_PORT, ['read', 'search']),
  m<WikiPort>('wiki.write', WIKI_PORT, ['write', 'confirm']),
  m<DeployObservationPort>('deployObservation.read', DEPLOY_OBSERVATION_PORT, [
    'readDeployments',
    'readProbe',
    'readLadder',
  ]),
  m<NotifyPort>('notify.send', NOTIFY_PORT, ['deliver']),
  m<UsageReadPort>('usage.read', MGW_USAGE_READ, ['purposeAdmission']),
  m<ConfigRepoPort>('configRepo.read', CONFIG_REPO_PORT, [
    'readRuntimeProfile',
    'readPathPolicy',
    'readLadder',
    'readRuntimeBinding',
  ]),
  m<ConfigRepoPort>('configRepo.write', CONFIG_REPO_PORT, [
    'proposeBinding',
    'confirm',
    'merge',
    'projectPath',
  ]),
  m<CiCauseSource>('ciCause.read', CI_CAUSE_SOURCE, ['read', 'current']),
]

function pick(port: unknown, methods: string[]): unknown {
  const o = port as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const m of methods)
    if (typeof o?.[m] === 'function') out[m] = (o[m] as (...a: unknown[]) => unknown).bind(port)
  return Object.freeze(out)
}

const TOKENS = [...new Set(PORT_METHODS.map(([, t]) => t))]

@Global()
@Module({
  imports: [ExtPortsModule],
  providers: [
    {
      provide: PH_PORTS,
      inject: TOKENS.map((token) => ({ token, optional: true })),
      useFactory: (...ports: unknown[]): PortHandles => {
        const byToken = new Map(TOKENS.map((t, i) => [t, ports[i]]))
        const handles: PortHandles = {}
        for (const [name, token, methods] of PORT_METHODS) {
          const port = byToken.get(token)
          if (port) handles[name] = pick(port, methods)
        }
        return handles
      },
    },
  ],
  exports: [PH_PORTS],
})
export class PhPortsModule {}
