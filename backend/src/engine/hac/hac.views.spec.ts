import { HacViews } from './hac.views'

// The definition read: what the pipeline page draws a line from. The registry's active version is
// the only source; this read touches neither the pool nor the artifact store, so both are fakes.

const resolved = () => ({
  ref: { name: 'w', version: 3 },
  start: { entry: 'first' },
  stations: [
    { id: 'first', role: 'r1', mode: 'auto' },
    { id: 'second', role: 'r2', mode: 'manual' },
  ],
  stationIndex: {
    first: {
      dispatches: true,
      hasGatingHumanGate: false,
      hasDetachedHumanGate: false,
      visits: true,
    },
    second: {
      dispatches: false,
      hasGatingHumanGate: true,
      hasDetachedHumanGate: false,
      visits: true,
      terminal: 'abort',
    },
  },
  transitions: [{ from: 'first', signal: 'accepted', to: 'second', origin: 'declared' }],
})

const viewsOf = (active: (name: string) => Promise<unknown>) =>
  new HacViews({} as never, { active } as never, {} as never)

describe('HacViews.definition', () => {
  it('answers the active version: stations in declaration order, their traits, the transitions', async () => {
    const views = viewsOf(async () => resolved())
    expect(await views.definition('w')).toEqual({
      name: 'w',
      version: 3,
      entry: 'first',
      stations: [
        {
          id: 'first',
          role: 'r1',
          mode: 'auto',
          terminal: null,
          entry: true,
          human_gate: false,
          dispatches: true,
        },
        {
          id: 'second',
          role: 'r2',
          mode: 'manual',
          terminal: 'abort',
          entry: false,
          human_gate: true,
          dispatches: false,
        },
      ],
      transitions: [{ from: 'first', to: 'second', signal: 'accepted', origin: 'declared' }],
    })
  })

  it('answers null when the name has no active version', async () => {
    const views = viewsOf(async () => null)
    expect(await views.definition('w')).toBeNull()
  })

  it('asks the registry for the name it was given', async () => {
    const asked: string[] = []
    const views = viewsOf(async (name) => {
      asked.push(name)
      return null
    })
    await views.definition('w')
    expect(asked).toEqual(['w'])
  })
})
