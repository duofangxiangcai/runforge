/**
 * 本地 useI18n，包在 vue-i18n 之外。
 *
 * locale 是「读取时取当前值」的字符串，不是 ref：
 *   const { t } = useI18n()
 *   const { t, locale } = useI18n()
 *     - locale 读取时返回当前语言字符串（String(i18n.locale) === 'en'）
 *     - 用 getter 实现，保证 setup 中和模板里都是最新值
 *   const { setLocale } = useI18n()   // 切换语言
 *
 * 底层用 vue-i18n；文案来自 ./index.ts 的 messages（格式与 vue-i18n 兼容）。
 */
import { useI18n as useVueI18n } from 'vue-i18n'
import { supportedLocales, defaultLocale, type Locale } from './index'

export interface LocalI18n {
  t: (key: string, values?: Record<string, unknown>) => string
  /** 只读的当前语言；用 getter 保证每次读取都是最新值 */
  readonly locale: string
  setLocale: (locale: string) => void
}

/** 模块级 i18n 实例，供 setup 外的工具函数读取 locale */
let globalGetLocale: (() => string) | null = null
let globalSetLocale: ((locale: string) => void) | null = null

export function installLocalI18n(getLocale: () => string, setLocaleFn: (locale: string) => void) {
  globalGetLocale = getLocale
  globalSetLocale = setLocaleFn
}

export function useI18n(): LocalI18n {
  // useScope: 'global' 允许在 setup 外调用（如测试的 runWithContext）
  const { t, locale: vueLocale } = useVueI18n({ useScope: 'global' })

  // locale 用 getter：读取时取 vue-i18n 的当前值（普通字符串）
  const locale = {
    get value() {
      return globalGetLocale ? globalGetLocale() : String(vueLocale.value)
    },
  }

  function setLocale(next: string) {
    const target = (supportedLocales as readonly string[]).includes(next)
      ? (next as Locale)
      : defaultLocale
    vueLocale.value = target
    if (globalSetLocale) globalSetLocale(target)
  }

  return {
    t: ((key: string, values?: Record<string, unknown>) =>
      t(key, values as Record<string, never>)) as LocalI18n['t'],
    // 兼容两种用法：String(i18n.locale) 和 i18n.locale（模板里）
    get locale() {
      return locale.value
    },
    setLocale,
  }
}
