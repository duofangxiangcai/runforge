/**
 * The little of Java's lexical structure the `junit` binding's readers need: where a string, char
 * or text-block literal ends, and the source with its comments blanked out. Read statically, like
 * the JavaScript and Python readers beside it; nothing here compiles anything.
 */

// The index just past the literal that starts at `i` (`"`, `'` or `"""`). An unterminated string or
// char literal ends at its line's end, an unterminated text block at the end of the source.
export function literalEnd(src: string, i: number): number {
  if (src.startsWith('"""', i)) {
    let j = i + 3
    while (j < src.length) {
      if (src[j] === '\\') j += 2
      else if (src.startsWith('"""', j)) return j + 3
      else j += 1
    }
    return src.length
  }
  const quote = src[i]
  let j = i + 1
  while (j < src.length && src[j] !== '\n') {
    if (src[j] === '\\') j += 2
    else if (src[j] === quote) return j + 1
    else j += 1
  }
  return j
}

/**
 * The source with every comment replaced by spaces, its line breaks kept, so an index and a line
 * number in the result are the same as in the source. Literals are left as they are: a `//` inside
 * a string is no comment, and an annotation inside a comment is no annotation.
 */
export function maskJavaComments(source: string): string {
  return mask(source, false)
}

function mask(source: string, literals: boolean): string {
  let out = ''
  let i = 0
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'") {
      const end = literalEnd(source, i)
      out += literals ? blank(source.slice(i, end)) : source.slice(i, end)
      i = end
    } else if (source.startsWith('//', i)) {
      const nl = source.indexOf('\n', i)
      const end = nl === -1 ? source.length : nl
      out += blank(source.slice(i, end))
      i = end
    } else if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2)
      const end = close === -1 ? source.length : close + 2
      out += blank(source.slice(i, end))
      i = end
    } else {
      out += ch
      i += 1
    }
  }
  return out
}
