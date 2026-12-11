import { createHash } from 'node:crypto'

// Stdlib-only helpers shared by the packs (plugins import no core module, P1; these mirror
// core/util/sha256 and core/util/escape-regexp). Object guard: `isObj` in ./plugin.

/** Lower-case hex SHA-256 of a string (utf8) or a Buffer. */
export const sha256Hex = (input: string | Buffer): string =>
  createHash('sha256').update(input).digest('hex')

/** `text` as a regular expression source that matches exactly it. */
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Repository-path glob as a RegExp; the same semantics as core/util/glob (`**\/` zero or more directories, `**` any run, `*`/`?` within a segment). */
export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i++
      }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}
