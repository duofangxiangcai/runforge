import { Test } from '@nestjs/testing'
import type { INestApplication } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { MAX_FILES } from './attachment-rules'
import { APP_GUARD } from '@nestjs/core'
import { AuthGuard } from '../core/governance/auth.guard'
import type { AttachmentUpload, CreateTicketInput } from './relay-contract'
import { RelayController } from './relay.controller'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { GitLabProjectsService } from './gitlab-projects.service'
import { RelayService } from './relay.service'

// The multipart create path over REAL HTTP. relay.controller.spec.ts calls the handler directly,
// which proves the policy checks but says nothing about the wiring — whether FilesInterceptor is
// mounted, whether multer parses the parts, whether the `ticket` text field survives as a string.
// That wiring is exactly what made the feature unreachable before this endpoint existed, so it gets
// a test that speaks HTTP. Node's built-in fetch/FormData/Blob keep it dependency-free; the service
// is stubbed, so nothing here touches ERPNext or a database.
describe('POST /api/relay/tickets/with-attachments (over HTTP)', () => {
  let app: INestApplication
  let baseUrl: string
  let seen: {
    identity?: Identity
    input?: CreateTicketInput
    files?: { fileName: string; size: number; text: string; contentType?: string }[]
    read?: string
  }

  const relayStub = {
    createWithAttachments: (
      identity: Identity,
      input: CreateTicketInput,
      files: AttachmentUpload[],
    ) => {
      seen = {
        identity,
        input,
        files: files.map((f) => ({
          fileName: f.fileName,
          size: f.size,
          text: Buffer.from(f.content).toString('utf8'),
          contentType: f.contentType,
        })),
      }
      return Promise.resolve({ ticket: { id: 'ISS-9' }, failedAttachments: [] })
    },
    readAttachment: (identity: Identity, ticketId: string, name: string) => {
      seen = { identity, read: `${ticketId}/${name}` }
      return Promise.resolve({
        fileName: 'Σχ "1".png',
        content: new Uint8Array([137, 80, 78, 71]),
        contentType: 'image/png',
      })
    },
  }

  beforeAll(async () => {
    const auth = new AuthService()
    auth.register('demo-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const moduleRef = await Test.createTestingModule({
      controllers: [RelayController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: RelayService, useValue: relayStub },
        // Unconfigured, because this suite is about HTTP transport rather than the repo picker: the
        // service then answers `{ configured: false }` without touching the network.
        {
          provide: GitLabProjectsService,
          useValue: new GitLabProjectsService(new IntegrationSettings([], {})),
        },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.setGlobalPrefix('api')
    await app.listen(0)
    baseUrl = await app.getUrl()
  })

  afterAll(async () => {
    await app?.close()
  })

  beforeEach(() => {
    seen = {}
  })

  const ticketPayload = {
    title: { en: 'Export crashes', de: '', zh: '' },
    direction: 'DE→CN',
    ticketType: 'Bug',
  }

  function post(form: FormData, authorization: string | null = 'Bearer demo-wang') {
    return fetch(`${baseUrl}/api/relay/tickets/with-attachments`, {
      method: 'POST',
      headers: authorization ? { Authorization: authorization } : {},
      body: form,
    })
  }

  it('parses the multipart parts and hands the service transport-free uploads', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))
    form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt')
    form.append('files', new Blob(['PNGDATA'], { type: 'image/png' }), 'shot.png')

    const res = await post(form)

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ ticket: { id: 'ISS-9' }, failedAttachments: [] })
    expect(seen.identity?.username).toBe('wang')
    expect(seen.input?.title.en).toBe('Export crashes')
    expect(seen.files).toEqual([
      { fileName: 'notes.txt', size: 5, text: 'hello', contentType: 'text/plain' },
      { fileName: 'shot.png', size: 7, text: 'PNGDATA', contentType: 'image/png' },
    ])
  })

  // Browsers send a part's filename as raw UTF-8 with no charset parameter; multer's default
  // (latin1) turned 'Prüfung ä.txt' into 'PrÃ¼fung Ã¤.txt' (L-0138).
  it('keeps a non-ASCII filename intact', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))
    form.append('files', new Blob(['hi'], { type: 'text/plain' }), 'Prüfung ä Σχ.txt')

    const res = await post(form)

    expect(res.status).toBe(201)
    expect(seen.files?.map((f) => f.fileName)).toEqual(['Prüfung ä Σχ.txt'])
  })

  it('accepts a ticket with no file parts', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))

    const res = await post(form)

    expect(res.status).toBe(201)
    expect(seen.files).toEqual([])
  })

  it('answers 400 with the problem list for a blocked file type, without creating anything', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))
    form.append('files', new Blob(['MZ'], { type: 'application/octet-stream' }), 'payload.exe')

    const res = await post(form)

    expect(res.status).toBe(400)
    const body = (await res.json()) as { problems: { kind: string; fileName: string }[] }
    expect(body.problems).toEqual([
      { kind: 'blocked-type', fileName: 'payload.exe', extension: 'exe' },
    ])
    expect(seen.files).toBeUndefined()
  })

  it('answers 400 when the ticket field is missing', async () => {
    const form = new FormData()
    form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt')

    const res = await post(form)

    expect(res.status).toBe(400)
    expect(seen.files).toBeUndefined()
  })

  it('answers 401 for an unauthenticated upload', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))
    form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt')

    const res = await post(form, null)

    expect(res.status).toBe(401)
    expect(seen.files).toBeUndefined()
  })

  // The download route sits under the same prefix as `GET tickets/:id`, so this also pins that the
  // single-segment route does not swallow it.
  it('serves the attachment bytes as a download over HTTP', async () => {
    const res = await fetch(`${baseUrl}/api/relay/tickets/HD-7/attachments/f1`, {
      headers: { Authorization: 'Bearer demo-wang' },
    })

    expect(res.status).toBe(200)
    expect(seen.read).toBe('HD-7/f1')
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-length')).toBe('4')
    // Forced download, with the quoted name reduced to safe ASCII and the real one percent-encoded.
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="__ _1_.png"; filename*=UTF-8''${encodeURIComponent('Σχ "1".png')}`,
    )
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([137, 80, 78, 71])
  })

  it('answers 401 for an unauthenticated download', async () => {
    const res = await fetch(`${baseUrl}/api/relay/tickets/HD-7/attachments/f1`)

    expect(res.status).toBe(401)
    expect(seen.read).toBeUndefined()
  })

  // Authentication has to be decided BEFORE multer reads the body, or an anonymous caller can make
  // the server buffer the full attachment allowance (5 x 10 MB) on every request and only then be
  // told 401. The observable proof: a request that would trip multer's own limits still comes back
  // 401 — the upload was never parsed. A handler-level check cannot do this, because interceptors
  // run first; only a guard does.
  it('rejects an unauthenticated upload before parsing the body', async () => {
    const form = new FormData()
    form.append('ticket', JSON.stringify(ticketPayload))
    for (let i = 0; i <= MAX_FILES; i++) {
      form.append('files', new Blob(['x']), `f${i}.txt`)
    }

    const res = await post(form, null)

    expect(res.status).toBe(401)
  })
})
