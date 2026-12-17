import type { LocaleModule } from '../types'

// The name a person reads for a station. One catalogue for every page that shows one: the ids the
// lines use are named here (`workflow/route-display.ts` lists them), and a station an admin added
// under an id of their own is shown as that id.
const stations: LocaleModule = {
  en: {
    stations: {
      name: {
        // The shipped lines' stations.
        spec: 'Spec',
        plan: 'Plan',
        'plan-lead': 'Plan lead',
        implement: 'Implement',
        qa: 'QA',
        review: 'Review',
        'release-gate': 'Release gate',
        release: 'Release',
        docs: 'Docs',
        done: 'Done',
        aborted: 'Aborted',
        triage: 'Triage',
        author: 'Author',
        config: 'Config',
        // Ids older lines used; a run pinned to an older version can still stand on one.
        intake: 'Intake',
        planning: 'Planning',
        implementing: 'Implementing',
        human_review: 'Human review',
        release_gate: 'Release gate',
        documentation: 'Documentation',
        answering: 'Answering',
        blocked: 'Blocked',
        suspended: 'Suspended',
        cancelled: 'Cancelled',
      },
    },
  },
  de: {
    stations: {
      name: {
        // The shipped lines' stations.
        spec: 'Spezifikation',
        plan: 'Planung',
        'plan-lead': 'Planverantwortung',
        implement: 'Umsetzung',
        qa: 'QS',
        review: 'Prüfung',
        'release-gate': 'Freigabegate',
        release: 'Freigabe',
        docs: 'Dokumentation',
        done: 'Fertig',
        aborted: 'Abgebrochen',
        triage: 'Sichtung',
        author: 'Autor',
        config: 'Konfiguration',
        // Ids older lines used; a run pinned to an older version can still stand on one.
        intake: 'Annahme',
        planning: 'Planung',
        implementing: 'Umsetzung',
        human_review: 'Menschliche Prüfung',
        release_gate: 'Freigabegate',
        documentation: 'Dokumentation',
        answering: 'Rückfrage',
        blocked: 'Blockiert',
        suspended: 'Ausgesetzt',
        cancelled: 'Storniert',
      },
    },
  },
  zh: {
    stations: {
      name: {
        // The shipped lines' stations.
        spec: '需求',
        plan: '计划',
        'plan-lead': '计划负责人',
        implement: '实现',
        qa: '质检',
        review: '评审',
        'release-gate': '发布闸门',
        release: '发布',
        docs: '文档',
        done: '完成',
        aborted: '已中止',
        triage: '分诊',
        author: '编写',
        config: '配置',
        // Ids older lines used; a run pinned to an older version can still stand on one.
        intake: '受理',
        planning: '计划',
        implementing: '实现',
        human_review: '人工评审',
        release_gate: '发布闸门',
        documentation: '文档',
        answering: '等待答复',
        blocked: '阻塞',
        suspended: '暂停',
        cancelled: '已取消',
      },
    },
  },
}

export default stations
