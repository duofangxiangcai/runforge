import type { LocaleModule } from '../types'

// Station-kind labels, workflow line names and the copy toast still used after P5 (old workflow pages removed).
const workflow: LocaleModule = {
  en: {
    workflow: {
      workflowName: {
        default: 'Default',
        bugfix: 'Bugfix',
        question: 'Question',
      },
      copied: 'Copied',
    },
  },
  de: {
    workflow: {
      workflowName: {
        default: 'Standard',
        bugfix: 'Fehlerbehebung',
        question: 'Frage',
      },
      copied: 'Kopiert',
    },
  },
  zh: {
    workflow: {
      workflowName: {
        default: '默认流程',
        bugfix: '缺陷修复',
        question: '问题答疑',
      },
      copied: '已复制',
    },
  },
}

export default workflow
