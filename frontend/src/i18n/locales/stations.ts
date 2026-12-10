import type { LocaleModule } from '../types'

// Station names and kinds, shared by the pipeline page and the run page (pipeline/stationLabel.ts).
const stations: LocaleModule = {
  en: {
    stations: {
      name: {
        intake: 'Intake',
        spec: 'Spec',
        planning: 'Planning',
        implementing: 'Implementing',
        qa: 'QA',
        human_review: 'Review',
        release: 'Release',
        release_gate: 'Release gate',
        documentation: 'Documentation',
        answering: 'Answering',
        done: 'Done',
        cancelled: 'Cancelled',
        blocked: 'Blocked',
        suspended: 'Suspended',
      },
      kind: {
        'human-gate': 'Person',
        'agent-run': 'Agent',
        'automatic-check': 'Check',
        approval: 'Approval',
        unknown: 'Unknown kind',
      },
    },
  },
  de: {
    stations: {
      name: {
        intake: 'Eingang',
        spec: 'Spezifikation',
        planning: 'Planung',
        implementing: 'Umsetzung',
        qa: 'QA',
        human_review: 'Review',
        release: 'Release',
        release_gate: 'Release-Freigabe',
        documentation: 'Dokumentation',
        answering: 'Antwort',
        done: 'Fertig',
        cancelled: 'Abgebrochen',
        blocked: 'Blockiert',
        suspended: 'Angehalten',
      },
      kind: {
        'human-gate': 'Person',
        'agent-run': 'Agent',
        'automatic-check': 'Prüfung',
        approval: 'Freigabe',
        unknown: 'Unbekannte Art',
      },
    },
  },
  zh: {
    stations: {
      name: {
        intake: '接收',
        spec: '规格',
        planning: '规划',
        implementing: '实现',
        qa: 'QA',
        human_review: '评审',
        release: '发布',
        release_gate: '发布关卡',
        documentation: '文档',
        answering: '回答',
        done: '完成',
        cancelled: '已取消',
        blocked: '阻塞',
        suspended: '挂起',
      },
      kind: {
        'human-gate': '人工',
        'agent-run': '智能体',
        'automatic-check': '检查',
        approval: '审批',
        unknown: '未知类型',
      },
    },
  },
}

export default stations
