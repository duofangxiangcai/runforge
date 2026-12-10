// openid-client is ESM only; see app.module.spec.ts. Nothing here calls it.
jest.mock('openid-client', () => ({}))

import { Controller, Delete, Get, Post, RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { AppModule } from '../../app.module'
import {
  HUMAN_APPROVAL_ROUTES,
  HUMAN_ONLY_ACTION_KEY,
  HumanOnly,
  NOT_AN_APPROVAL,
} from './human-approval.guard'
import type { HumanApprovalRoute } from './human-approval.guard'

type Cls = new (...args: never[]) => object

// Every controller reachable from AppModule, read from module metadata (as route-census.spec.ts).
function realControllers(): Cls[] {
  const seen = new Set<unknown>()
  const found = new Set<Cls>()
  const walk = (mod: unknown): void => {
    const ref = (mod as { forwardRef?: () => unknown })?.forwardRef?.() ?? mod
    const cls = (ref as { module?: unknown }).module ?? ref
    if (!cls || seen.has(cls)) return
    seen.add(cls)
    const meta = (key: string): unknown[] => [
      ...((Reflect.getMetadata(key, cls as object) as unknown[]) ?? []),
      ...(((ref as Record<string, unknown>)[key] as unknown[]) ?? []),
    ]
    meta(MODULE_METADATA.CONTROLLERS).forEach((c) => found.add(c as Cls))
    meta(MODULE_METADATA.IMPORTS).forEach(walk)
  }
  walk(AppModule)
  return [...found]
}

const WRITES = new Set([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
])

interface Handler {
  key: string // Controller.handler
  decorated: boolean
  isWrite: boolean
  method: string
  path: string
}

function handlersOf(cls: Cls): Handler[] {
  const prefix = (Reflect.getMetadata(PATH_METADATA, cls) as string | undefined) ?? ''
  const out: Handler[] = []
  for (const name of Object.getOwnPropertyNames(cls.prototype)) {
    const fn = (cls.prototype as Record<string, unknown>)[name]
    if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue
    const sub = (Reflect.getMetadata(PATH_METADATA, fn) as string | undefined) ?? ''
    const verb = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod
    out.push({
      key: `${cls.name}.${name}`,
      decorated: Reflect.hasMetadata(HUMAN_ONLY_ACTION_KEY, fn),
      isWrite: WRITES.has(verb),
      method: RequestMethod[verb],
      path: [prefix, sub].filter(Boolean).join('/'),
    })
  }
  return out
}

// The three assertions, as a function so the fixtures below can prove each one goes red.
function problems(
  controllers: Cls[],
  table: readonly HumanApprovalRoute[],
  notAnApproval: Readonly<Record<string, string>>,
): { undecorated: string[]; notInTable: string[]; unclassified: string[] } {
  const handlers = new Map(controllers.flatMap(handlersOf).map((h) => [h.key, h]))
  const covered = new Set(
    table.map((r) => r.controller).concat(Object.keys(notAnApproval).map((k) => k.split('.')[0])),
  )
  const tableKeys = new Set(table.map((r) => `${r.controller}.${r.handler}`))
  const undecorated = table
    .filter((r) => {
      const h = handlers.get(`${r.controller}.${r.handler}`)
      return !h || !h.decorated || h.method !== r.method || h.path !== r.path
    })
    .map((r) => `${r.controller}.${r.handler}`)
  const notInTable = [...handlers.values()]
    .filter((h) => h.decorated && !tableKeys.has(h.key))
    .map((h) => h.key)
  const unclassified = [...handlers.values()]
    .filter(
      (h) =>
        h.isWrite &&
        covered.has(h.key.split('.')[0]) &&
        !tableKeys.has(h.key) &&
        !(h.key in notAnApproval),
    )
    .map((h) => h.key)
  return { undecorated, notInTable, unclassified }
}

describe('human-approval census', () => {
  const controllers = realControllers()
  const found = problems(controllers, HUMAN_APPROVAL_ROUTES, NOT_AN_APPROVAL)

  it('walks a plausible number of real controllers', () => {
    expect(controllers.length).toBeGreaterThan(40)
  })

  it('1: every table route carries @HumanOnly (same verb and path)', () => {
    expect(found.undecorated).toEqual([])
  })

  it('2: every @HumanOnly route is in the table', () => {
    expect(found.notInTable).toEqual([])
  })

  it('3: every other write route of a covered controller is in NOT_AN_APPROVAL', () => {
    expect(found.unclassified).toEqual([])
  })

  it('keeps the table and the not-an-approval list disjoint, and the table audit actions unique', () => {
    const keys = HUMAN_APPROVAL_ROUTES.map((r) => `${r.controller}.${r.handler}`)
    expect(keys.filter((k) => k in NOT_AN_APPROVAL)).toEqual([])
    const actions = HUMAN_APPROVAL_ROUTES.map((r) => r.action)
    expect(new Set(actions).size).toBe(actions.length)
  })

  it('uses the audit action the decorator declares in the table', () => {
    for (const r of HUMAN_APPROVAL_ROUTES) {
      const cls = controllers.find((c) => c.name === r.controller)
      const fn = cls && (cls.prototype as Record<string, unknown>)[r.handler]
      if (fn && Reflect.hasMetadata(HUMAN_ONLY_ACTION_KEY, fn as object)) {
        expect(Reflect.getMetadata(HUMAN_ONLY_ACTION_KEY, fn as object)).toBe(r.action)
      }
    }
  })

  describe('proves it can go red (fixtures)', () => {
    @Controller('fx')
    class OkFixture {
      @Post('a')
      @HumanOnly('fx.a')
      a() {}
      @Post('b')
      b() {}
    }
    @Controller('fx')
    class BareFixture {
      @Post('a')
      a() {}
    }
    @Controller('fx')
    class ExtraFixture {
      @Delete('z')
      @HumanOnly('fx.z')
      z() {}
      @Get('read')
      read() {}
    }
    const row: HumanApprovalRoute = {
      controller: 'OkFixture',
      handler: 'a',
      method: 'POST',
      path: 'fx/a',
      action: 'fx.a',
    }

    it('is clean when table, decorators and the not-an-approval list agree', () => {
      expect(problems([OkFixture], [row], { 'OkFixture.b': 'fixture' })).toEqual({
        undecorated: [],
        notInTable: [],
        unclassified: [],
      })
    })

    it('reds on a table route whose decorator was removed', () => {
      const bare = { ...row, controller: 'BareFixture' }
      expect(problems([BareFixture], [bare], {}).undecorated).toEqual(['BareFixture.a'])
    })

    it('reds on a table route that does not exist (renamed or moved handler)', () => {
      expect(problems([OkFixture], [{ ...row, handler: 'gone' }], {}).undecorated).toEqual([
        'OkFixture.gone',
      ])
    })

    it('reds on a decorated route missing from the table', () => {
      expect(problems([ExtraFixture], [], {}).notInTable).toEqual(['ExtraFixture.z'])
    })

    it('reds on a new write route of a covered controller nobody classified', () => {
      expect(problems([OkFixture], [row], {}).unclassified).toEqual(['OkFixture.b'])
    })
  })
})
