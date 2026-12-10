import type { LocaleModule } from '../types'

// Run row labels still used by pipeline/runRow.ts (the old run page and its keys were removed in P5).
const runPage: LocaleModule = {
  en: {
    runPage: {
      meta: {
        lineVersion: '{line}, version {version}',
      },
    },
  },
  de: {
    runPage: {
      meta: {
        lineVersion: '{line}, Version {version}',
      },
    },
  },
  zh: {
    runPage: {
      meta: {
        lineVersion: '{line}，版本 {version}',
      },
    },
  },
}

export default runPage
