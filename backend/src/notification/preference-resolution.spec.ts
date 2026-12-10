import { channelEnabled, resolvePreference } from './preference-resolution'

const on = { all: { enabled: true, readOnly: false }, channels: {} }
const off = { all: { enabled: false, readOnly: false }, channels: {} }

describe('resolvePreference', () => {
  it('defaults to enabled when nothing is configured anywhere', () => {
    const r = resolvePreference({})
    expect(r.all.enabled).toBe(true)
    expect(r.all.readOnly).toBe(false)
  })

  it('lets a person override the kind default', () => {
    expect(resolvePreference({ workflowResource: on, subscriberWorkflow: off }).all.enabled).toBe(
      false,
    )
  })

  it('lets a per-kind setting override the same person blanket setting', () => {
    expect(resolvePreference({ subscriberGlobal: off, subscriberWorkflow: on }).all.enabled).toBe(
      true,
    )
  })

  it('refuses to let anything override a read-only kind', () => {
    // Without this, the first person to silence approval timeouts finds out by missing an approval.
    const critical = { all: { enabled: true, readOnly: true }, channels: {} }
    const r = resolvePreference({
      workflowResource: critical,
      subscriberGlobal: off,
      subscriberWorkflow: off,
    })
    expect(r.all.enabled).toBe(true)
    expect(r.all.readOnly).toBe(true)
  })

  it('falls back to `all` for a channel nobody has an opinion about', () => {
    // A channel added later must not arrive switched off for everyone who ever opened settings.
    expect(channelEnabled(resolvePreference({ subscriberGlobal: on }), 'teams')).toBe(true)
  })

  it('lets one channel be switched off without touching the others', () => {
    const r = resolvePreference({
      subscriberWorkflow: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: false } },
      },
    })
    expect(channelEnabled(r, 'inbox')).toBe(true)
    expect(channelEnabled(r, 'teams')).toBe(false)
  })

  it('keeps every channel of a read-only kind enabled', () => {
    const r = resolvePreference({
      workflowResource: { all: { enabled: true, readOnly: true }, channels: {} },
      subscriberWorkflow: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: false } },
      },
    })
    expect(channelEnabled(r, 'teams')).toBe(true)
  })

  it('switches every channel off when the blanket setting is off', () => {
    const r = resolvePreference({ subscriberGlobal: off })
    expect(channelEnabled(r, 'inbox')).toBe(false)
    expect(channelEnabled(r, 'teams')).toBe(false)
  })

  it('lets a per-kind channel setting override the same channel set globally', () => {
    // A spread order that applies subscriberGlobal after subscriberWorkflow would let the global
    // value win in both directions below, instead of the more specific per-kind one.
    const globalOnWorkflowOff = resolvePreference({
      subscriberGlobal: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: true } },
      },
      subscriberWorkflow: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: false } },
      },
    })
    expect(channelEnabled(globalOnWorkflowOff, 'teams')).toBe(false)

    const globalOffWorkflowOn = resolvePreference({
      subscriberGlobal: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: false } },
      },
      subscriberWorkflow: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: true } },
      },
    })
    expect(channelEnabled(globalOffWorkflowOn, 'teams')).toBe(true)
  })

  it('keeps a channel the kind default disabled off when no subscriber level has an opinion', () => {
    // Dropping the base spread for a non-read-only workflowResource (or placing it after the
    // subscriber levels) would let this channel fall back to `all` and read as enabled.
    const r = resolvePreference({
      workflowResource: {
        all: { enabled: true, readOnly: false },
        channels: { teams: { enabled: false } },
      },
    })
    expect(channelEnabled(r, 'teams')).toBe(false)
    expect(channelEnabled(r, 'inbox')).toBe(true)
  })
})
