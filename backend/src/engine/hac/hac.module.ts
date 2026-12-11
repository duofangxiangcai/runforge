import { Module } from '@nestjs/common'
import { SatModule } from '../../edges/sat/sat.module'
import { StoModule } from '../../edges/sto/sto.module'
import { DEBUG_TERMINAL_PORT } from '../../runtime/cap/cap.types'
import { MODEL_GATEWAY_V2, type ModelGateway } from '../../runtime/mgw/mgw.types'
import { RunEngine } from '../eng/run-engine'
import { WfrModule } from '../wfr/wfr.module'
import { HacTerminalGateway, HacTerminals } from './hac-terminal'
import { HacController } from './hac.controller'
import {
  HAC_ASSIST_MODEL,
  HAC_ENGINE,
  HAC_PSEUDONYMS,
  HAC_TERMINAL,
  type AssistModelPort,
  type PseudonymReversalPort,
  type RunEnginePort,
} from './hac.ports'
import { HacViews } from './hac.views'
import { HumanActionsService } from './human-actions.service'
import './hac.schema'

const ASSIST_SYSTEM: Record<'translate' | 'draft', string> = {
  translate:
    'Translate the text for a reviewer. Keep identifiers, code and quoted strings unchanged. Output only the translation.',
  draft:
    'Draft a short, factual reason or comment the reviewer can edit and confirm. Output only the draft.',
}

// assist over MGW (K-136, HI-9): a stateless call in the person's operation; no Verdict, no Worker.
function assistOver(mgw: ModelGateway): AssistModelPort {
  return {
    call: async (ctx, req) => {
      const r = await mgw.call(ctx, {
        purpose: req.purpose,
        messages: [
          { role: 'system', content: ASSIST_SYSTEM[req.kind] },
          { role: 'user', content: req.input, untrusted: true },
        ],
        maxOutputTokens: 2000,
      })
      return r.ok
        ? { ok: true, text: r.text, usageLogId: r.usageLogId }
        : { ok: false, error: `${r.refusal}: ${r.evidence}` }
    },
  }
}

// HAC: POST /api/actions (admit pipeline, decision / refusal records), the Run page / Run list /
// Plan / PendingItem / board / HealthAlert read views, and the debug-terminal attach socket.
// Bound here, type-checked against HAC's ports: ENG (RunEngine), CAP (DEBUG_TERMINAL_PORT), MGW
// (MODEL_GATEWAY_V2). VEX, SWP and EXT.drain bind HAC_VEX / HAC_SWEEP / HAC_OPERATOR_EFFECTS from
// their own @Global modules. HAC_EXTERNAL_EVIDENCE has no owner yet: externalFact gates refuse
// (externalEvidenceUnreadable, fail closed).
@Module({
  imports: [StoModule, WfrModule, SatModule],
  controllers: [HacController],
  providers: [
    HumanActionsService,
    HacViews,
    HacTerminals,
    HacTerminalGateway,
    {
      provide: HAC_ENGINE,
      inject: [RunEngine],
      useFactory: (engine: RunEngine): RunEnginePort => engine,
    },
    { provide: HAC_TERMINAL, useExisting: DEBUG_TERMINAL_PORT },
    { provide: HAC_ASSIST_MODEL, inject: [MODEL_GATEWAY_V2], useFactory: assistOver },
    {
      provide: HAC_PSEUDONYMS,
      inject: [MODEL_GATEWAY_V2],
      useFactory: (mgw: ModelGateway): PseudonymReversalPort => ({
        reversePseudonym: (r) => mgw.reversePseudonym(r),
      }),
    },
  ],
  exports: [HumanActionsService],
})
export class HacModule {}
