/**
 * Repository-path glob, the one implementation for scope and path matching (VEX Unit `paths`,
 * EXT ref scopes, STO/VEX file reads, STO credential names): `**\/` any number of directories (none
 * included), `**` any run of characters, `*` any run within one segment, `?` one character other
 * than '/'. Anchored at both ends; everything else is literal.
 */
export function globToRegExp(glob: string, flags = ''): RegExp {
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
  return new RegExp(`^${re}$`, flags)
}

export function globMatch(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path)
}
