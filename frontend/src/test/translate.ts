import { messages } from '@/i18n'

/**
 * A `t` that resolves a key against the real English catalog and fills `{name}` placeholders. A spec
 * that asserts on this text fails on a wrong key, where a key-echo stub would pass for any key.
 *
 * Inside a `vi.mock` factory (which is hoisted above the imports), load it with
 * `const { translate } = await import('@/test/translate')`.
 */
export function translate(key: string, params?: Record<string, unknown>): string {
  let node: unknown = messages.en
  for (const part of key.split('.')) {
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
  }
  let text = typeof node === 'string' ? node : key
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.split(`{${name}}`).join(String(value))
  }
  return text
}
