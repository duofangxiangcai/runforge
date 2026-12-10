import { describe, expect, it } from 'vitest'
import { messages, supportedLocales } from './index'
import { normalizeMessages } from './messages'

type Tree = { [k: string]: string | Tree }

function get(tree: Tree, path: string): unknown {
  return path.split('.').reduce<unknown>((n, k) => (n as Tree | undefined)?.[k], tree)
}

describe('merged messages', () => {
  // The upload component prints the key when a message is missing.
  it.each(['attachments', 'dragText', 'invalidFormat', 'maxExceeded', 'uploading'])(
    'carries the upload.%s message in every locale',
    (key) => {
      for (const locale of supportedLocales) {
        expect(get(messages[locale] as Tree, `upload.${key}`), `${locale}.upload.${key}`).toEqual(
          expect.stringMatching(/\S/),
        )
      }
    },
  )

  // vue-i18n treats an empty message as missing and renders the key. A blank label is a literal in the
  // component, never an empty message.
  it('has no empty message in any locale', () => {
    const empty: string[] = []
    const walk = (locale: string, node: Tree, path: string) => {
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string') {
          if (v.trim() === '') empty.push(`${locale}.${path}${k}`)
        } else walk(locale, v, `${path}${k}.`)
      }
    }
    for (const locale of supportedLocales) walk(locale, messages[locale] as Tree, '')
    expect(empty).toEqual([])
  })
})

describe('normalizeMessages', () => {
  it('keeps a sibling `text` label instead of unwrapping the whole subtree', () => {
    const normalized = normalizeMessages(messages) as Record<string, Tree>
    // runViews.col has a legitimate `text: "Text"` column; treating that object as an ICU wrapper
    // used to replace the entire column catalogue, so every runViews.col.* label rendered as a key.
    expect(get(normalized.en, 'runViews.col.subject')).toBe('Subject')
    expect(get(normalized.zh, 'runViews.col.subject')).toBe('主体')
    expect(get(normalized.en, 'logs.text')).toBe('Text')
  })

  it('still unwraps explicit ICU messages', () => {
    const normalized = normalizeMessages({
      en: { demo: { text: '{n, plural, one {# item} other {# items}}', fmt: 'icu' } },
    }) as Record<string, Tree>
    expect(get(normalized.en, 'demo')).toBe('{n, plural, one {# item} other {# items}}')
  })
})
