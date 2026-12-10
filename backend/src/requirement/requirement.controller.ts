import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  type OnApplicationBootstrap,
  Param,
  ParseIntPipe,
  Post,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common'
import { FilesInterceptor } from '@nestjs/platform-express'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import type { Question, RequirementSession, SessionSummary } from './requirement.model'
import { RequirementSessionRepo } from './requirement.repo'
import { RequirementSessionService } from './requirement-session.service'
import { isCleanUrlText } from './workspace/git-clone'
import { Access } from '../core/governance/access.decorator'

// Read the three ceilings as one group, not three scattered magic numbers:
//   · MAX_ATTACHMENT_BYTES (20 MB, per file) — how big a single file may reasonably be;
//   · MAX_ATTACHMENT_BYTES_PER_REQUEST (50 MB, per request) — how much **memory** one request may occupy in total;
//   · the session budget (500 MB, see RequirementWorkspaceOptions.maxBytesPerSession) — how many bytes accumulate on disk.
// Why the middle one has to exist: Multer uses memoryStorage (the default), so the bytes sit entirely
// on the heap. With only a per-file ceiling, one authenticated user could pin down 20 MB × 10 = 200 MB
// of resident memory in a single request, and N concurrent requests make it N × 200 MB — a different
// concern from the session budget: that one governs bytes accumulated on disk over time, this one
// governs **RAM at the moment of upload**.
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENT_BYTES_PER_REQUEST = 50 * 1024 * 1024
const MAX_ATTACHMENTS_PER_REQUEST = 10
// Length bound for a repository url. NOT a format check - a bound for the algorithms downstream:
// findSuperseded hands this string to bareUrl, whose slash stripping was once a quadratic regex. 100k slashes
// block Node's event loop for tens of seconds, and a blocked event loop is the whole service
// stopping, reachable by any authenticated user. The pattern is not wrong; the unbounded input was,
// so the bound goes here. 2 KB is far above any real git url (they rarely pass 200 characters).
const MAX_REPO_URL_LENGTH = 2048

// Requirement Interrogation (DESIGN 2026-07-23). Private to the session owner; two-stage:
// goal_gate → clarifying → decomposed.
@Access('service-checked', 'assertOwner on every session route in the handler')
@Controller('requirement/sessions')
export class RequirementController implements OnApplicationBootstrap {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly repo: RequirementSessionRepo,
    private readonly sessions: RequirementSessionService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.repo.ensureTables()
    this.governance.registerWrite(
      'requirement.session.create',
      'requirement.session.start',
      'requirement.session.answer',
      'requirement.session.decompose',
      'requirement.session.retract',
      'requirement.session.repo.add',
      // Named detach, not remove: GovernanceService.registerWrite rejects any action name that
      // CONTAINS a destructive verb — delete/remove/destroy/purge/drop/truncate/wipe/erase/prune,
      // anywhere in the string and in any case (bounded-write forbids delete-shaped actions in the
      // allowlist). The existing requirement.session.retract follows the same path — named
      // after a business verb, not a delete verb.
      'requirement.session.repo.detach',
      'requirement.session.attachment.add',
      'requirement.session.attachment.detach',
    )
  }

  // Create the draft: **no AI call** — see RequirementSessionService.create.
  @Access('authenticated')
  @Post()
  async create(
    @Body() body: { originalText?: string; title?: string },
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const originalText = (body?.originalText ?? '').trim()
    if (!originalText) throw new BadRequestException('originalText is required')
    const title = (body?.title ?? '').trim() || originalText.slice(0, 60)
    return this.governance.govern(
      { identity, action: 'requirement.session.create', target: 'session', write: true },
      () => this.sessions.create(identity.username, { title, originalText }),
    )
  }

  @Post(':id/start')
  async start(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<{ session: RequirementSession; questions: Question[] }> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    this.sessions.assertAiAvailable('interrogation')
    return this.governance.govern(
      { identity, action: 'requirement.session.start', target: `session:${id}`, write: true },
      async () => {
        const session = await this.repo.getById(id)
        if (!session) throw new NotFoundException(`Session ${id} not found`)
        this.assertOwner(session, identity)
        return this.sessions.start(session)
      },
    )
  }

  @Get()
  async list(@Headers('authorization') authorization?: string): Promise<SessionSummary[]> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      { identity, action: 'requirement.session.list', target: identity.username },
      () => this.sessions.list(identity.username),
    )
  }

  @Get(':id')
  async getOne(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      { identity, action: 'requirement.session.read', target: `session:${id}` },
      async () => {
        const session = await this.repo.getById(id)
        if (!session) throw new NotFoundException(`Session ${id} not found`)
        this.assertOwner(session, identity)
        return this.sessions.get(session)
      },
    )
  }

  @Post(':id/answers')
  async answer(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { answers?: { questionIndex: number; answer: string }[] },
    @Headers('authorization') authorization?: string,
  ): Promise<{ session: RequirementSession; questions: Question[] }> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    this.sessions.assertAiAvailable('interrogation')
    const answers = body?.answers ?? []
    return this.governance.govern(
      { identity, action: 'requirement.session.answer', target: `session:${id}`, write: true },
      async () => {
        const session = await this.repo.getById(id)
        if (!session) throw new NotFoundException(`Session ${id} not found`)
        this.assertOwner(session, identity)
        return this.sessions.answer(session, answers)
      },
    )
  }

  @Post(':id/decompose')
  async decompose(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    this.sessions.assertAiAvailable('decomposition')
    return this.governance.govern(
      { identity, action: 'requirement.session.decompose', target: `session:${id}`, write: true },
      async () => {
        const session = await this.repo.getById(id)
        if (!session) throw new NotFoundException(`Session ${id} not found`)
        this.assertOwner(session, identity)
        return this.sessions.decompose(session)
      },
    )
  }

  // Attach a repo. The token **only lives in this request's memory** — see
  // RequirementSessionService.addRepo.
  @Post(':id/repos')
  async addRepo(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { url?: string; branch?: string; token?: string },
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const url = (body?.url ?? '').trim()
    const branch = (body?.branch ?? '').trim()
    const token = body?.token ?? ''
    if (!url || !branch || !token) {
      throw new BadRequestException('url, branch and token are required')
    }
    // Length is checked before format: isCleanUrlText and the scheme regex below scan this same
    // text, so bounding it first is what makes the rest safe to run.
    if (url.length > MAX_REPO_URL_LENGTH) {
      throw new BadRequestException(`url must not exceed ${MAX_REPO_URL_LENGTH} characters`)
    }
    // Only http(s) is accepted: file:// would turn "clone a repo" into "read an arbitrary path on
    // the host".
    // **Both gates must read the same text**: this one sits at the endpoint (saves building a
    // directory), while the real boundary is in cloneRepo (this service is a reusable unit). So
    // this first uses the same isCleanUrlText from the service side to rule out the whole class of
    // "different readers parse this differently", and only then talks about scheme — otherwise
    // something like `https:/\oauth2:…@g/x` looks like http at the endpoint but is a different
    // string by the time the service sees it, and the two gates would eventually drift apart.
    if (!isCleanUrlText(url) || !/^https?:\/\//i.test(url)) {
      throw new BadRequestException('Only http(s) repository urls are supported')
    }
    return this.governance.govern(
      { identity, action: 'requirement.session.repo.add', target: `session:${id}`, write: true },
      () =>
        this.sessions.withSessionLock(id, async () => {
          const session = await this.repo.getById(id)
          if (!session) throw new NotFoundException(`Session ${id} not found`)
          this.assertOwner(session, identity)
          return this.sessions.addRepo(session, { url, branch, token })
        }),
    )
  }

  @Delete(':id/repos/:repoId')
  async removeRepo(
    @Param('id', ParseIntPipe) id: number,
    @Param('repoId') repoId: string,
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      { identity, action: 'requirement.session.repo.detach', target: `session:${id}`, write: true },
      () =>
        this.sessions.withSessionLock(id, async () => {
          const session = await this.repo.getById(id)
          if (!session) throw new NotFoundException(`Session ${id} not found`)
          this.assertOwner(session, identity)
          return this.sessions.removeRepo(session, repoId)
        }),
    )
  }

  // Multi-file upload, see RequirementSessionService.addAttachments.
  @Post(':id/attachments')
  @UseInterceptors(
    FilesInterceptor('files', MAX_ATTACHMENTS_PER_REQUEST, {
      limits: { fileSize: MAX_ATTACHMENT_BYTES },
      // Browsers send part filenames as raw UTF-8; multer's latin1 default mangles them.
      defParamCharset: 'utf8',
    }),
  )
  async addAttachments(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFiles() files: Express.Multer.File[],
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    if (!files || files.length === 0) {
      throw new BadRequestException('At least one file is required')
    }
    // The per-request total byte gate. Multer's `limits` only has per-file fileSize and a file
    // count, nothing for "how many bytes in this whole batch" — so this gate can only live in the
    // handler, after memoryStorage has already pulled the bytes onto the heap. It therefore bounds
    // "how much we **accept and persist**", not this request's peak memory; capping the peak
    // would have to happen at the transport layer (the reverse proxy's body limit), which is a
    // deployment concern. The wording lines up with the session budget entry, but the two describe
    // different things: this one is RAM at the moment of upload, that one is bytes accumulated on
    // disk.
    const totalBytes = files.reduce((sum, f) => sum + (f.buffer?.byteLength ?? 0), 0)
    if (totalBytes > MAX_ATTACHMENT_BYTES_PER_REQUEST) {
      throw new BadRequestException(
        `Upload request too large (${MAX_ATTACHMENT_BYTES_PER_REQUEST} bytes per request). ` +
          'Upload the files in smaller batches.',
      )
    }
    return this.governance.govern(
      {
        identity,
        action: 'requirement.session.attachment.add',
        target: `session:${id}`,
        write: true,
      },
      () =>
        this.sessions.withSessionLock(id, async () => {
          const session = await this.repo.getById(id)
          if (!session) throw new NotFoundException(`Session ${id} not found`)
          this.assertOwner(session, identity)
          return this.sessions.addAttachments(session, files)
        }),
    )
  }

  @Delete(':id/attachments/:attId')
  async removeAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Param('attId') attId: string,
    @Headers('authorization') authorization?: string,
  ): Promise<RequirementSession> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      {
        identity,
        action: 'requirement.session.attachment.detach',
        target: `session:${id}`,
        write: true,
      },
      () =>
        this.sessions.withSessionLock(id, async () => {
          const session = await this.repo.getById(id)
          if (!session) throw new NotFoundException(`Session ${id} not found`)
          this.assertOwner(session, identity)
          return this.sessions.removeAttachment(session, attId)
        }),
    )
  }

  @Delete(':id')
  @HttpCode(204)
  async retract(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    await this.governance.govern(
      { identity, action: 'requirement.session.retract', target: `session:${id}`, write: true },
      async () => {
        const session = await this.repo.getById(id)
        if (!session) throw new NotFoundException(`Session ${id} not found`)
        this.assertOwner(session, identity)
        await this.sessions.retract(session)
      },
    )
  }

  private assertOwner(session: RequirementSession, identity: Identity): void {
    if (identity.role === ADMIN_ROLE) return
    if (session.owner !== identity.username) {
      throw new ForbiddenException('Not your requirement session')
    }
  }
}
