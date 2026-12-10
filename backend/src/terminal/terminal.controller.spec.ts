import { BadRequestException, RequestMethod, UnauthorizedException } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import { AuthService } from '../core/governance/auth.service'
import { InMemoryCredentialStore } from './credential-store'
import { InMemoryProfileStore } from './profile-store'
import { MockSshProxy } from './ssh-proxy.port'
import { TerminalService } from './terminal.service'
import { TerminalController } from './terminal.controller'

// No controller spec existed for this file before family 1a touched `storeCredential` — the seven
// findings the family closes are meant to be exercised, not just compiled. This covers that one
// converted handler; it does not attempt the rest of the controller's surface.

const TOKEN = 'Bearer t-wang'

function makeController() {
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  gov.registerWrite(
    'terminal.profile.create',
    'terminal.profile.update',
    'terminal.credential.store',
  )
  const auth = new AuthService()
  auth.register('t-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
  const service = new TerminalService(
    new InMemoryProfileStore(),
    new InMemoryCredentialStore(),
    gov,
    audit,
    new MockSshProxy(),
  )
  return new TerminalController(auth, service)
}

describe('TerminalController — storeCredential', () => {
  it('stores a well-formed credential and returns only its authRef', async () => {
    const controller = makeController()
    const out = await controller.storeCredential(
      { authRef: 'ssh-build01', kind: 'password', value: 's3cr3t' },
      TOKEN,
    )
    expect(out).toEqual({ authRef: 'ssh-build01' })
  })

  // `kind` stays permissive on purpose (see the schema's comment in terminal.controller.ts): any
  // value other than the literal 'password' falls back to 'key', it is never rejected.
  it('treats an unrecognised kind as "key" rather than rejecting it', async () => {
    const controller = makeController()
    await expect(
      controller.storeCredential(
        { authRef: 'ssh-x', kind: 'nonsense' as never, value: 'v' },
        TOKEN,
      ),
    ).resolves.toEqual({ authRef: 'ssh-x' })
  })

  // `storeCredential` is not `async` — `parseBody` throws synchronously, before any `Promise` is
  // returned, so these assert a synchronous throw rather than `.rejects` on one.
  it('answers 400, not 500, for a non-string authRef', () => {
    const controller = makeController()
    expect(() => controller.storeCredential({ authRef: 42 as never, value: 'v' }, TOKEN)).toThrow(
      BadRequestException,
    )
  })

  it('answers 400, not 500, for a non-string value', () => {
    const controller = makeController()
    expect(() =>
      controller.storeCredential({ authRef: 'ssh-x', value: 42 as never }, TOKEN),
    ).toThrow(BadRequestException)
  })

  it('answers 400, not 500, for an absent body', () => {
    const controller = makeController()
    expect(() => controller.storeCredential(undefined as never, TOKEN)).toThrow(BadRequestException)
  })

  // The ordering invariant every family-1a handler is supposed to keep: an unauthenticated caller
  // gets 401 regardless of whether the body is well-formed, never a 400 that tells an
  // unauthenticated prober its JSON didn't parse.
  it('rejects a missing Authorization header with 401, even when the body is malformed', () => {
    const controller = makeController()
    expect(() =>
      controller.storeCredential({ authRef: 42 as never, value: 'v' }, undefined),
    ).toThrow(UnauthorizedException)
  })

  it('rejects an unknown token with 401, even when the body is malformed', () => {
    const controller = makeController()
    expect(() =>
      controller.storeCredential({ authRef: 42 as never, value: 'v' }, 'Bearer nope'),
    ).toThrow(UnauthorizedException)
  })
})

// A session opened over HTTP got a live SSH channel that no WebSocket ever took and nothing ever
// tore down: it held a PTY and a slot of the user's concurrent-session limit until restart. Sessions
// open only through the WebSocket gateway, which owns the channel and closes it.
describe('TerminalController — closeSession', () => {
  it.each([undefined, {}, { sessionId: 42 }, { sessionId: '  ' }])(
    'answers 400 for a body without a session id: %p',
    async (body) => {
      await expect(makeController().closeSession(body, TOKEN)).rejects.toThrow(BadRequestException)
    },
  )

  it('answers 401 before looking at the body', async () => {
    await expect(makeController().closeSession(undefined, undefined)).rejects.toThrow(
      UnauthorizedException,
    )
  })

  it('closes by id and answers ok', async () => {
    await expect(makeController().closeSession({ sessionId: 'sess-x' }, TOKEN)).resolves.toEqual({
      ok: true,
    })
  })
})

describe('TerminalController: session routes', () => {
  function routes(): Array<{ method: RequestMethod; path: string }> {
    const proto = TerminalController.prototype as unknown as Record<string, unknown>
    return Object.getOwnPropertyNames(proto)
      .map((name) => proto[name])
      .filter((fn): fn is object => typeof fn === 'function')
      .filter((fn) => Reflect.hasMetadata(PATH_METADATA, fn))
      .map((fn) => ({
        method: Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod,
        path: Reflect.getMetadata(PATH_METADATA, fn) as string,
      }))
  }

  it('exposes no HTTP route that opens a session', () => {
    expect(routes()).not.toContainEqual({ method: RequestMethod.POST, path: 'session' })
  })

  it('keeps the profile and credential routes', () => {
    expect(routes()).toContainEqual({ method: RequestMethod.POST, path: 'profiles' })
    expect(routes()).toContainEqual({ method: RequestMethod.POST, path: 'credentials' })
  })
})
