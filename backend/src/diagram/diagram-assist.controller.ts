import { Body, Controller, Headers, Post } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { asDiagramType, type Annotation } from '../agent/diagram-artifact'
import { DiagramAssistService } from './diagram-assist.service'
import { Access } from '../core/governance/access.decorator'

// The diagram-assist BFF (spec 2026-06-17). Two EGRESS endpoints that ground a model draft in the KB
// corpus: annotation (step 3) and EARS requirements (step 4). Same envelope as KbController —
// authenticate -> govern (one audit entry per call). Only the idea / diagram code / annotation text +
// retrieved chunks reach the model; never a caller identity (enforced in the streamer's field
// allowlist). Always returns a valid payload — model failure degrades to the deterministic transform
// inside the service.
// A string field of the untyped body, or ''. Anything else (a number, an object) is not text the
// caller wrote, so it is not stringified into the prompt.
function asText(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// The string elements of an array field, or []. Non-string elements are dropped rather than
// stringified (`String({})` would put "[object Object]" into the prompt as annotation text).
function asTextList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

@Controller('diagram')
export class DiagramAssistController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly assist: DiagramAssistService,
  ) {}

  @Access('authenticated')
  @Post('annotate')
  annotate(
    @Body() body: { idea?: string; diagramType?: string; diagramCode?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const idea = asText(body?.idea)
    const diagramCode = asText(body?.diagramCode)
    const diagramType = asDiagramType(body?.diagramType)
    return this.governance.govern({ identity, action: 'diagram.annotate', target: idea }, () =>
      this.assist.annotate(idea, diagramType, diagramCode, identity.username),
    )
  }

  @Access('authenticated')
  @Post('requirements')
  requirements(
    @Body() body: { idea?: string; diagramCode?: string; annotation?: Annotation },
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const idea = asText(body?.idea)
    const diagramCode = asText(body?.diagramCode)
    const annotation: Annotation = {
      title: asText(body?.annotation?.title),
      description: asText(body?.annotation?.description),
      nodeNotes: asTextList(body?.annotation?.nodeNotes),
      assumptions: asTextList(body?.annotation?.assumptions),
    }
    return this.governance.govern({ identity, action: 'diagram.requirements', target: idea }, () =>
      this.assist.draftRequirements(idea, diagramCode, annotation, identity.username),
    )
  }
}
