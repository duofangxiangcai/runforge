import { describe, it } from 'vitest'
import { checkPair, type MirrorPair } from './mirrorCrosscheck'
// Every frontend file that restates a backend contract by hand is read next to its backend source as
// `?raw` text (see mirrorCrosscheck.ts for why) and compared there. Entry kinds: `same` = every
// declaration both sides share must agree (field names for object shapes, members for unions and
// const lists); `subset` = a known, deliberate gap, the mirror may be narrower but never invent;
// `merged`/`renamed` = the frontend builds the shape differently; `functions` = a logic mirror whose
// thresholds and vocabularies must match; `route` = a REST client that must still call the
// controller's path. Design record: docs/superpowers/specs/2026-10-08-api-fetch-design.md, part 3.
// P5 (redesign): pairs whose backend was rewritten (old workflow/, harness/, ai-ops, eval) or whose
// mirror was deleted are gone; the new engine's clients are pinned by their own specs.
import mToolchain from '@/workflow/toolchainApi.ts?raw'
import bPkt from '../../../backend/src/toolchain-api/toolchain-runs.controller.ts?raw'
import m26 from '@/workflow/station6Drafts.ts?raw'
import b28 from '../../../backend/src/kb-api/station6-drafts.controller.ts?raw'
import m35 from '@/ai/types.ts?raw'
import b36 from '../../../backend/src/core/ai-provider/ai-provider.types.ts?raw'
import bAiRefusal from '../../../backend/src/core/ai-provider/refusal.ts?raw'
import bAiRoutes from '../../../backend/src/core/ai-provider/routes.ts?raw'
import bAiIndex from '../../../backend/src/core/ai-provider/index.ts?raw'
import bAiTester from '../../../backend/src/core/ai-provider/ai-provider.tester.ts?raw'
import m37 from '@/agent/types.ts?raw'
import b38 from '../../../backend/src/agent/agent-shape.ts?raw'
import m44 from '@/activity/activity.ts?raw'
import b45 from '../../../backend/src/activity/activity.ts?raw'
import m48 from '@/kb/contract.ts?raw'
import b49 from '../../../backend/src/core/kb/kb-shape.ts?raw'
import m50 from '@/kb/askStream.ts?raw'
import b51 from '../../../backend/src/core/kb/answer/answer.types.ts?raw'
import m52 from '@/kb/degraded.ts?raw'
import b53 from '../../../backend/src/core/kb/kb-shape.ts?raw'
import m56 from '@/relay/attachments.ts?raw'
import b57 from '../../../backend/src/relay/attachment-rules.ts?raw'
import m68 from '@/auth/roles.ts?raw'
import b69 from '../../../backend/src/core/governance/demo-accounts.ts?raw'
import m70 from '@/notification/contract.ts?raw'
import b71 from '../../../backend/src/notification/notification-preference.repo.ts?raw'
import m72 from '@/terminal/validation.ts?raw'
import b73 from '../../../backend/src/terminal/connection-profile.ts?raw'
import termContract from '@/terminal/contract.ts?raw'
import termProfile from '../../../backend/src/terminal/connection-profile.ts?raw'

const pairs: MirrorPair[] = [
  {
    mirror: 'workflow/toolchainApi.ts  <-  toolchain-api/toolchain-runs.controller.ts',
    mirrorSource: mToolchain,
    backendSource: bPkt,
    route: 'workflow',
  },
  {
    mirror: 'workflow/station6Drafts.ts  <-  kb-api/station6-drafts.controller.ts',
    mirrorSource: m26,
    backendSource: b28,
    route: 'kb/station6/drafts',
  },
  {
    mirror: 'ai/types.ts  <-  core/ai-provider/ai-provider.types.ts',
    mirrorSource: m35,
    backendSource: b36,
    same: '*',
    except: ['AiProviderView'],
    merged: [['AiProviderView', ['AiProvider', 'AiProviderView']]],
  },
  {
    mirror: 'ai/types.ts  <-  core/ai-provider/refusal.ts',
    mirrorSource: m35,
    backendSource: bAiRefusal,
    same: ['RefusalCode'],
  },
  {
    mirror: 'ai/types.ts  <-  core/ai-provider/routes.ts',
    mirrorSource: m35,
    backendSource: bAiRoutes,
    same: ['RouteRow'],
  },
  {
    mirror: 'ai/types.ts  <-  core/ai-provider/index.ts',
    mirrorSource: m35,
    backendSource: bAiIndex,
    same: ['ImportReportEntry'],
  },
  {
    mirror: 'ai/types.ts  <-  core/ai-provider/ai-provider.tester.ts',
    mirrorSource: m35,
    backendSource: bAiTester,
    renamed: [['TestResult', 'ConnectionTestResult']],
  },
  {
    mirror: 'agent/types.ts  <-  agent/agent-shape.ts',
    mirrorSource: m37,
    backendSource: b38,
    same: '*',
    subset: ['RunRecord'],
  },
  {
    mirror: 'activity/activity.ts  <-  activity/activity.ts',
    mirrorSource: m44,
    backendSource: b45,
    same: '*',
    functions: [['canViewAllActivity', 'canViewAllActivity']],
  },
  {
    mirror: 'kb/contract.ts  <-  core/kb/kb-shape.ts',
    mirrorSource: m48,
    backendSource: b49,
    fieldsIn: [['SearchResult', ['degraded']]],
  },
  {
    mirror: 'kb/askStream.ts  <-  core/kb/answer/answer.types.ts',
    mirrorSource: m50,
    backendSource: b51,
    same: '*',
  },
  {
    mirror: 'kb/degraded.ts  <-  core/kb/kb-shape.ts',
    mirrorSource: m52,
    backendSource: b53,
    same: '*',
  },
  {
    mirror: 'relay/attachments.ts  <-  relay/attachment-rules.ts',
    mirrorSource: m56,
    backendSource: b57,
    same: '*',
  },
  {
    mirror: 'auth/roles.ts  <-  core/governance/demo-accounts.ts',
    mirrorSource: m68,
    backendSource: b69,
    same: '*',
  },
  {
    mirror: 'notification/contract.ts  <-  notification/notification-preference.repo.ts',
    mirrorSource: m70,
    backendSource: b71,
    same: '*',
  },
  {
    mirror: 'terminal/validation.ts  <-  terminal/connection-profile.ts',
    mirrorSource: m72,
    backendSource: b73,
    contains: ['65535'],
  },
  {
    mirror: 'terminal/contract.ts  <-  terminal/connection-profile.ts',
    mirrorSource: termContract,
    backendSource: termProfile,
    same: '*',
    except: ['ConnectionProfile'],
    merged: [['ConnectionProfile', ['ConnectionProfile', 'ProfileInput']]],
    renamed: [['ProfileDraft', 'ProfileInput']],
  },
]

for (const pair of pairs) {
  describe(`mirror ${pair.mirror}`, () => {
    for (const t of checkPair(pair)) it(t.title, t.run)
  })
}
