/**
 * 把遗留的 ICU 消息对象 { text: '...', fmt: 'icu' } 规范化为 vue-i18n
 * 可直接编译的字符串。vue-i18n 11 原生支持 ICU 复数语法（{n, plural, one{..} other{..}}），
 * 但不认识 { text, fmt } 包装对象。
 *
 * 递归遍历整个 messages 树，只转换「含 text 字符串且 fmt==='icu'」的对象。
 * 不能把 fmt 缺省也算进去：日志表和运行视图里存在合法的 `text` 列头 key，
 * 那样会把整个对象错当成一条 ICU 消息，令同级的其它 key 全部解析失败。
 */
import type { Messages } from './types'

function normalizeNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNode)
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.text === 'string' && obj.fmt === 'icu') {
      return obj.text
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) out[k] = normalizeNode(v)
    return out
  }
  return value
}

/** 把遗留的 ICU 包装对象转换为 vue-i18n 可编译的纯字符串树 */
export function normalizeMessages<T extends Messages>(messages: T): T {
  return normalizeNode(messages) as T
}
