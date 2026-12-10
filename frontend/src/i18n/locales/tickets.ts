import type { LocaleModule } from '../types'

const tickets: LocaleModule = {
  en: {
    tickets: {
      sourceErpnext: 'ERPNext',
      sourceJira: 'Jira',
      sourceInternal: 'Workbench',
      statusOpen: 'Open',
      statusAccepted: 'Accepted',
      statusInDev: 'In Dev',
      statusInReview: 'In Review',
      statusDone: 'Done',
      statusCancelled: 'Cancelled',

      typeFeature: 'Feature',
      typeBug: 'Bug',
      typeQuestion: 'Question',
      typeSpec: 'Spec',

      draftTranslate: 'Translate',
      draftTranslateTo: 'Translate to {lang}',
      draftUndoTranslate: 'Undo',
      draftTranslateFailed: 'Could not translate this draft.',

      attachmentTooMany: 'At most {limit} files per ticket.',
      attachmentTooLarge: 'That file is larger than {limit}.',
      attachmentBlockedType: '.{ext} files cannot be attached.',
    },
  },
  de: {
    tickets: {
      sourceErpnext: 'ERPNext',
      sourceJira: 'Jira',
      sourceInternal: 'Workbench',
      statusOpen: 'Offen',
      statusAccepted: 'Angenommen',
      statusInDev: 'In Entwicklung',
      statusInReview: 'In Prüfung',
      statusDone: 'Erledigt',
      statusCancelled: 'Abgebrochen',

      typeFeature: 'Feature',
      typeBug: 'Fehler',
      typeQuestion: 'Frage',
      typeSpec: 'Spezifikation',

      draftTranslate: 'Übersetzen',
      draftTranslateTo: 'Ins {lang} übersetzen',
      draftUndoTranslate: 'Rückgängig',
      draftTranslateFailed: 'Dieser Entwurf konnte nicht übersetzt werden.',

      attachmentTooMany: 'Höchstens {limit} Dateien pro Ticket.',
      attachmentTooLarge: 'Diese Datei ist größer als {limit}.',
      attachmentBlockedType: '.{ext}-Dateien können nicht angehängt werden.',
    },
  },
  zh: {
    tickets: {
      sourceErpnext: 'ERPNext',
      sourceJira: 'Jira',
      sourceInternal: 'Workbench',

      statusOpen: '待处理',
      statusAccepted: '已接受',
      statusInDev: '开发中',
      statusInReview: '评审中',
      statusDone: '已完成',
      statusCancelled: '已取消',

      typeFeature: '功能',
      typeBug: '缺陷',
      typeQuestion: '问题',
      typeSpec: '规格',

      draftTranslate: '译',
      draftTranslateTo: '译成 {lang}',
      draftUndoTranslate: '撤销',
      draftTranslateFailed: '这段草稿翻译失败。',

      attachmentTooMany: '每张工单最多 {limit} 个文件。',
      attachmentTooLarge: '该文件超过 {limit}。',
      attachmentBlockedType: '不能附加 .{ext} 文件。',
    },
  },
}

export default tickets
