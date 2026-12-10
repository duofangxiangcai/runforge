import { defineStore } from 'pinia'
import type { TimeZone } from '@/utils/datetime'
import { readStoredChoice, writeStoredChoice } from '@/utils/storedChoice'

const KEY = 'workbench.timezone'
const VALID = ['Asia/Shanghai', 'Europe/Berlin'] as const satisfies readonly TimeZone[]
// The runtime list must name every member of the TimeZone union in @/utils/datetime: a zone added
// there and not here would be refused on read and on set. This fails to compile when one is missing.
const coversEveryZone: [Exclude<TimeZone, (typeof VALID)[number]>] extends [never] ? true : false =
  true
void coversEveryZone

interface SettingsState {
  explicitTimezone: TimeZone | null
}

export const useSettingsStore = defineStore('settings', {
  state: (): SettingsState => ({ explicitTimezone: readStoredChoice(KEY, VALID) }),
  actions: {
    setTimezone(tz: TimeZone) {
      if (!(VALID as readonly string[]).includes(tz)) return
      this.explicitTimezone = tz
      writeStoredChoice(KEY, tz)
    },
  },
})
