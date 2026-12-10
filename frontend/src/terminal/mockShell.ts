import { byCodeUnit } from '../utils/order'
import { fallbackT, type T } from './translate'

// The Mock FS interpreter (DESIGN-0022 — the REQ-0002 mock target, the *other* side of the per-tab
// seam). A tiny, deterministic, in-memory file system + command set so the demo terminal works fully
// offline with no server. Pure: `runCommand` maps (state, line) → (newState, output) with no I/O, so
// it is unit-testable and identical every run.

export interface MockFs {
  // path → file contents; directory paths (no trailing slash) are listed in `dirs`.
  files: Record<string, string>
  dirs: string[]
  cwd: string
}

const MOCK_HOME = '/home/wang'

export function newMockFs(t: T = fallbackT): MockFs {
  return {
    dirs: ['/', '/home', MOCK_HOME, '/etc'],
    files: {
      [`${MOCK_HOME}/README.md`]: t('terminal.mock.readme'),
      [`${MOCK_HOME}/notes.txt`]: t('terminal.mock.notes'),
      '/etc/hostname': 'workbench-mock',
    },
    cwd: MOCK_HOME,
  }
}

export interface ShellResult {
  fs: MockFs
  output: string
  cleared?: boolean
  exit?: boolean
}

function resolve(cwd: string, arg: string): string {
  if (!arg || arg === '.') return cwd
  let path = arg.startsWith('/') ? arg : `${cwd}/${arg}`
  const parts: string[] = []
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  path = '/' + parts.join('/')
  return path === '/' ? '/' : path
}

function runCd(fs: MockFs, arg: string, t: T): ShellResult {
  const target = resolve(fs.cwd, arg || MOCK_HOME)
  if (!fs.dirs.includes(target)) {
    return { fs, output: t('terminal.mock.cdNoDir', { arg }) }
  }
  return { fs: { ...fs, cwd: target }, output: '' }
}

// The direct children of `dir` (sub-directories with a trailing `/`), sorted.
function childrenOf(fs: MockFs, dir: string): string[] {
  const prefix = dir === '/' ? '/' : `${dir}/`
  const children = new Set<string>()
  for (const d of fs.dirs) {
    if (d !== dir && d.startsWith(prefix)) {
      const tail = d.slice(prefix.length).split('/')[0]
      if (tail) children.add(tail + '/')
    }
  }
  for (const f of Object.keys(fs.files)) {
    if (f.startsWith(prefix)) {
      const tail = f.slice(prefix.length).split('/')[0]
      if (tail && !f.slice(prefix.length).includes('/')) children.add(tail)
    }
  }
  return [...children].sort(byCodeUnit)
}

function runLs(fs: MockFs, arg: string, t: T): ShellResult {
  const dir = resolve(fs.cwd, arg)
  if (!fs.dirs.includes(dir)) {
    if (fs.files[dir] !== undefined) return { fs, output: dir.split('/').pop() ?? dir }
    return { fs, output: t('terminal.mock.lsNoFile', { arg }) }
  }
  return { fs, output: childrenOf(fs, dir).join('  ') }
}

function runCat(fs: MockFs, arg: string, t: T): ShellResult {
  if (!arg) return { fs, output: t('terminal.mock.catNoOperand') }
  const file = resolve(fs.cwd, arg)
  if (fs.files[file] === undefined) {
    return {
      fs,
      output: fs.dirs.includes(file)
        ? t('terminal.mock.catIsDirectory', { arg })
        : t('terminal.mock.catNoFile', { arg }),
    }
  }
  return { fs, output: fs.files[file] }
}

export function runCommand(fs: MockFs, line: string, t: T = fallbackT): ShellResult {
  const trimmed = line.trim()
  if (!trimmed) return { fs, output: '' }
  const [cmd, ...rest] = trimmed.split(/\s+/)
  const arg = rest.join(' ')

  switch (cmd) {
    case 'pwd':
      return { fs, output: fs.cwd }
    case 'whoami':
      return { fs, output: 'wang' }
    case 'help':
      return { fs, output: t('terminal.mock.help') }
    case 'clear':
      return { fs, output: '', cleared: true }
    case 'exit':
      return { fs, output: 'logout', exit: true }
    case 'echo':
      return { fs, output: arg }
    case 'cd':
      return runCd(fs, arg, t)
    case 'ls':
      return runLs(fs, arg, t)
    case 'cat':
      return runCat(fs, arg, t)
    default:
      return { fs, output: t('terminal.mock.commandNotFound', { cmd }) }
  }
}
