import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Production `.ts` files under `dir` (selfchecks, specs and tests excluded; node_modules skipped). */
export function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.ts$/.test(name) && !/\.(selfcheck|spec|test)\.ts$/.test(name)) out.push(p)
  }
  return out
}
