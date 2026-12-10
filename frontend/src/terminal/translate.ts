import { messages } from '@/i18n'

// `useI18n()` needs a Vue setup context, so pure terminal helpers (reducers, the mock shell, the
// providers) accept this translator from their caller. The catalog-backed default keeps those pure
// helpers usable in isolation (unit tests, plain reducers) without re-introducing a hardcoded string.
export type T = (key: string, values?: Record<string, unknown>) => string

function lookup(tree: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (node, segment) =>
      node && typeof node === 'object' ? (node as Record<string, unknown>)[segment] : undefined,
    tree,
  )
}

export const fallbackT: T = (key, values) => {
  const raw = lookup(messages.en, key.split('.'))
  if (typeof raw !== 'string') return key
  return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
    values && name in values ? String(values[name]) : match,
  )
}
