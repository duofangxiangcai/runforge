import { KIND_DEFAULTS } from './kind-defaults'

describe('the kb.freshness kind', () => {
  // Inbox only and silenceable, like `docs.draft.abandoned`: one owner's own list, and a team
  // channel full of freshness lists is how a notification centre stops being read.
  it('goes to the inbox only and can be switched off', () => {
    expect(KIND_DEFAULTS['kb.freshness']).toEqual({
      channels: ['inbox'],
      preference: { all: { enabled: true, readOnly: false }, channels: {} },
    })
  })
})

describe('the signal.alert kind', () => {
  // A firing alert is a point where a person must act: pushed to both channels and not silenceable,
  // like gate.waiting (2026-10-13 ruling). The dedupe key (once per UTC day) bounds the volume.
  it('goes to inbox and teams and cannot be switched off', () => {
    expect(KIND_DEFAULTS['signal.alert']).toEqual({
      channels: ['inbox', 'teams'],
      preference: { all: { enabled: true, readOnly: true }, channels: {} },
    })
  })
})

describe('the jobrun.suspended.stalled kind', () => {
  // Discovered by missing it, like a stalled gate: inbox and Teams, not silenceable.
  it('goes to inbox and Teams and cannot be switched off', () => {
    expect(KIND_DEFAULTS['jobrun.suspended.stalled']).toEqual({
      channels: ['inbox', 'teams'],
      preference: { all: { enabled: true, readOnly: true }, channels: {} },
    })
  })
})

describe('the infrastructure.outage kind', () => {
  // Route-speed A11: every run waits on an outage, and it is discovered by missing it.
  it('goes to the inbox and Teams and cannot be switched off', () => {
    expect(KIND_DEFAULTS['infrastructure.outage']).toEqual({
      channels: ['inbox', 'teams'],
      preference: { all: { enabled: true, readOnly: true }, channels: {} },
    })
  })
})
