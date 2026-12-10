import { sep } from 'node:path'

/**
 * `p` with the platform separator turned into `/`: the form a repository path, a bundle entry or a
 * baseline names a file in on every OS. The identity on POSIX, where a backslash is an ordinary
 * filename character and stays.
 *
 * Not for a path whose writer may have used either separator whatever the host (one typed by a
 * user or an Agent): that one needs every backslash turned round on Linux too, a different rule.
 */
export function toPosixPath(p: string): string {
  return p.split(sep).join('/')
}
