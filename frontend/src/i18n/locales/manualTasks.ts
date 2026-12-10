import type { LocaleModule } from '../types'

// Menu label of the manual-tasks page (the old per-panel keys were removed in P5).
const manualTasks: LocaleModule = {
  en: {
    manualTasks: {
      nav: 'Manual tasks',
      actionTitle: '{action}: {name}',
    },
  },
  de: {
    manualTasks: {
      nav: 'Manuelle Aufgaben',
      // 未翻译（有意为之）：格式模板的冒号在德语中相同。
      actionTitle: '{action}: {name}',
    },
  },
  zh: {
    manualTasks: {
      nav: '人工任务',
      actionTitle: '{action}：{name}',
    },
  },
}

export default manualTasks
