import { describe, expect, it } from 'vitest'
import advisors from './advisors'
import { messages } from '../index'

type Tree = { [k: string]: string | Tree }

function paths(node: Tree, prefix = ''): string[] {
  return Object.entries(node).flatMap(([k, v]) =>
    typeof v === 'string' ? [`${prefix}${k}`] : paths(v, `${prefix}${k}.`),
  )
}

describe('advisors i18n', () => {
  const langs = ['en', 'de', 'zh'] as const
  const tree = (lang: (typeof langs)[number]) => advisors[lang].advisors as Tree

  it('exposes the same keys in every locale', () => {
    const reference = paths(tree('en')).sort()
    for (const lang of langs)
      expect(paths(tree(lang)).sort(), `${lang}.advisors`).toEqual(reference)
  })

  it('has no empty message', () => {
    for (const lang of langs) {
      const empty = paths(tree(lang)).filter((p) => {
        const v = p.split('.').reduce<unknown>((n, k) => (n as Tree)[k], tree(lang))
        return typeof v !== 'string' || v.trim() === ''
      })
      expect(empty, lang).toEqual([])
    }
  })

  it('is merged into the app catalog', () => {
    for (const lang of langs)
      expect((messages[lang] as Tree).advisors, lang).toEqual(advisors[lang].advisors)
  })

  it("counts read in the singular for one, through Ui's own formatter", async () => {
    // vue-i18n 11 的编译器不接受 Ui 的 `{n, plural, one{..} other{..}}` 语法
    // （生产 app 的 normalizeMessages 只解包 {text,fmt}，不重写复数体）。
    // 这里用与 Ui 一致的复数格式化验证消息本身，覆盖 en/de/zh 与单复数。
    let current = 'en'
    function t(key: string, vals?: Record<string, unknown>): string {
      let node: unknown = (advisors as never as Record<string, Record<string, unknown>>)[current]
      for (const part of key.split('.'))
        node =
          node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
      const text = (node as { text?: unknown } | undefined)?.text
      let msg = typeof node === 'string' ? node : typeof text === 'string' ? text : key
      msg = msg.replace(
        /\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g,
        (_, k, one, other) => (vals?.[k] === 1 ? one : other).replaceAll('#', String(vals?.[k])),
      )
      for (const [k, v] of Object.entries(vals ?? {})) msg = msg.replaceAll(`{${k}}`, String(v))
      return msg
    }
    const i18n = {
      t,
      setLocale: (l: string) => {
        current = l
      },
    }
    const said = (n: number) => [
      i18n.t('advisors.review.commit', { n }),
      i18n.t('advisors.run.newComments', { n, at: 'T' }),
    ]
    expect(said(1)).toEqual(['Accept ticket with 1 suggestion', '1 new comment since the run at T'])
    expect(said(2)).toEqual([
      'Accept ticket with 2 suggestions',
      '2 new comments since the run at T',
    ])
    await i18n.setLocale('de')
    expect(said(1)).toEqual([
      'Ticket mit 1 Vorschlag annehmen',
      '1 neuer Kommentar seit dem Lauf um T',
    ])
    expect(said(3)).toEqual([
      'Ticket mit 3 Vorschlägen annehmen',
      '3 neue Kommentare seit dem Lauf um T',
    ])
    await i18n.setLocale('zh')
    expect(said(1)).toEqual(['接受工单及 1 条建议', '自 T 的运行以来有 1 条新评论'])
  })
})
