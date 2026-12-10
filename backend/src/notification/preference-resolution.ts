import type { NotificationChannel, Preference } from './notification.model'

export interface PreferenceLevels {
  // The kind's own default. The only level that may set readOnly.
  workflowResource?: Preference
  // This person's blanket setting.
  subscriberGlobal?: Preference
  // This person, this kind.
  subscriberWorkflow?: Preference
}

const DEFAULT: Preference = { all: { enabled: true, readOnly: false }, channels: {} }

/**
 * Merges the three levels, later overriding earlier, with the one exception that gives levels their
 * point: a kind declared `readOnly` cannot be switched off from below.
 *
 * Pure — the caller reads the rows and passes them down, the shape approver-resolution.ts uses for
 * the same reason. This is where a hand-written implementation goes wrong quietly, so it is the part
 * with no I/O in it.
 */
export function resolvePreference(levels: PreferenceLevels): Preference {
  const base = levels.workflowResource ?? DEFAULT

  if (base.all.readOnly) {
    // Nothing below may narrow it: not `all`, and not a single channel. A kind that is read-only
    // "off" is a contradiction nobody has needed, so readOnly implies delivered.
    return { all: { ...base.all }, channels: { ...base.channels } }
  }

  return {
    all: {
      enabled:
        levels.subscriberWorkflow?.all.enabled ??
        levels.subscriberGlobal?.all.enabled ??
        base.all.enabled,
      readOnly: false,
    },
    channels: {
      ...base.channels,
      ...levels.subscriberGlobal?.channels,
      ...levels.subscriberWorkflow?.channels,
    },
  }
}

/**
 * Whether one channel is delivered under an already-resolved preference.
 *
 * A channel with no entry falls back to `all` rather than defaulting to off — Novu's rule, and the
 * reason a channel added later is not silently disabled for everyone who has ever saved a setting.
 */
export function channelEnabled(resolved: Preference, channel: NotificationChannel): boolean {
  if (!resolved.all.enabled) return false
  return resolved.channels[channel]?.enabled ?? true
}
