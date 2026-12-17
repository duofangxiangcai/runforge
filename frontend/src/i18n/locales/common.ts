import type { LocaleModule } from '../types'

const common: LocaleModule = {
  en: {
    common: {
      loadFailed: 'Could not load the data',
      retry: 'Retry',
      save: 'Save',
      edit: 'Edit',
      search: 'Search',
      refresh: 'Refresh',
      close: 'Close',
      name: 'Name',
      copy: 'Copy',
      reset: 'Reset',
    },
    // Upload labels; without them the component prints the key.
    upload: {
      attachments: 'Attachments',
      dragText: 'Drop files here or click to upload',
      invalidFormat: '{name} is not an accepted file type ({accept})',
      maxExceeded: 'You can add up to {max} files',
      uploading: 'Uploading',
    },
  },
  de: {
    common: {
      loadFailed: 'Die Daten konnten nicht geladen werden',
      retry: 'Erneut versuchen',
      save: 'Speichern',
      edit: 'Bearbeiten',
      search: 'Suchen',
      refresh: 'Aktualisieren',
      close: 'Schließen',
      // 未翻译（有意为之）：Name 在德语中与英语拼写相同。
      name: 'Name',
      copy: 'Kopieren',
      reset: 'Zurücksetzen',
    },
    upload: {
      attachments: 'Anhänge',
      dragText: 'Dateien hierher ziehen oder zum Hochladen klicken',
      invalidFormat: '{name} ist kein erlaubter Dateityp ({accept})',
      maxExceeded: 'Es sind höchstens {max} Dateien erlaubt',
      uploading: 'Wird hochgeladen',
    },
  },
  zh: {
    common: {
      loadFailed: '加载失败',
      retry: '重试',
      save: '保存',
      edit: '编辑',
      search: '搜索',
      refresh: '刷新',
      close: '关闭',
      name: '名称',
      copy: '复制',
      reset: '重置',
    },
    upload: {
      attachments: '附件',
      dragText: '将文件拖到此处，或点击上传',
      invalidFormat: '{name} 不是允许的文件类型（{accept}）',
      maxExceeded: '最多可添加 {max} 个文件',
      uploading: '上传中',
    },
  },
}

export default common
