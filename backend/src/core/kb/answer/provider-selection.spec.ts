import {
  CODE_SEARCH_DENIED_TOOLS,
  CODE_SEARCH_TOOLS,
  findClaudeBin,
  pickWindowsExecutable,
} from './provider-selection'

describe('findClaudeBin (PATH lookup, per platform)', () => {
  const previous = process.env.CLAUDE_BIN
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.CLAUDE_BIN
    } else {
      process.env.CLAUDE_BIN = previous
    }
  })

  it('asks `which` on POSIX and returns the bare name', () => {
    const exec = jest.fn().mockReturnValue('/usr/local/bin/claude\n')
    expect(findClaudeBin({ platform: 'linux', exec })).toBe('claude')
    expect(exec).toHaveBeenCalledWith('which', ['claude'])
  })

  // The bug this whole branch exists for: `which` is not a program on Windows, so the lookup threw
  // ENOENT and a logged-in claude.exe was reported as "no CLI on this box".
  it('asks `where` on Windows and returns the resolved path, CRLF trimmed', () => {
    const exec = jest.fn().mockReturnValue('C:\\Users\\dev\\.local\\bin\\claude.exe\r\n')
    expect(findClaudeBin({ platform: 'win32', exec })).toBe(
      'C:\\Users\\dev\\.local\\bin\\claude.exe',
    )
    expect(exec).toHaveBeenCalledWith('where', ['claude'])
  })

  it('honors CLAUDE_BIN as the name to look up', () => {
    process.env.CLAUDE_BIN = 'claude-next'
    const exec = jest.fn().mockReturnValue('/usr/bin/claude-next\n')
    expect(findClaudeBin({ platform: 'linux', exec })).toBe('claude-next')
    expect(exec).toHaveBeenCalledWith('which', ['claude-next'])
  })

  it('returns null when the lookup exits non-zero or is itself missing', () => {
    const exec = jest.fn(() => {
      throw new Error('ENOENT')
    })
    expect(findClaudeBin({ platform: 'linux', exec })).toBeNull()
    expect(findClaudeBin({ platform: 'win32', exec })).toBeNull()
  })

  // A `.cmd` shim is what an npm-global install puts on PATH. Reporting it as found would hand
  // `spawn` something CreateProcess cannot start; the only way to run it is through a shell, and a
  // shell is exactly what the fixed argument vector rules out (the system prompt is free text).
  it('treats a Windows .cmd shim as not found rather than as something to spawn', () => {
    const exec = jest.fn().mockReturnValue('C:\\npm\\claude.cmd\r\n')
    expect(findClaudeBin({ platform: 'win32', exec })).toBeNull()
  })

  it('takes the first spawnable match when `where` lists a shim ahead of the real binary', () => {
    const exec = jest.fn().mockReturnValue('C:\\npm\\claude.cmd\r\nC:\\bin\\claude.exe\r\n')
    expect(findClaudeBin({ platform: 'win32', exec })).toBe('C:\\bin\\claude.exe')
  })

  // `where` rejects a path argument outright (exit 2), so an operator pointing CLAUDE_BIN at a real
  // binary would otherwise get "no CLI" — the filesystem answers it without a subprocess.
  it('checks an explicit path on disk instead of running a lookup', () => {
    process.env.CLAUDE_BIN = 'C:\\tools\\claude.exe'
    const exec = jest.fn()
    expect(findClaudeBin({ platform: 'win32', exec, exists: () => true })).toBe(
      'C:\\tools\\claude.exe',
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('returns null for an explicit path that is not there', () => {
    process.env.CLAUDE_BIN = '/opt/claude/bin/claude'
    expect(findClaudeBin({ platform: 'linux', exists: () => false })).toBeNull()
  })

  it('applies the same extension rule to an explicit Windows path', () => {
    process.env.CLAUDE_BIN = 'C:\\npm\\claude.cmd'
    expect(findClaudeBin({ platform: 'win32', exists: () => true })).toBeNull()
  })

  it('puts no extension rule on POSIX, where an extensionless file is the normal case', () => {
    process.env.CLAUDE_BIN = '/opt/claude/bin/claude'
    expect(findClaudeBin({ platform: 'linux', exists: () => true })).toBe('/opt/claude/bin/claude')
  })
})

describe('pickWindowsExecutable', () => {
  it('returns null for empty or shim-only output', () => {
    expect(pickWindowsExecutable('')).toBeNull()
    expect(pickWindowsExecutable('\r\n  \r\n')).toBeNull()
    expect(pickWindowsExecutable('C:\\npm\\claude.cmd\r\nC:\\npm\\claude.bat\r\n')).toBeNull()
  })

  it('matches the extension case-insensitively', () => {
    expect(pickWindowsExecutable('C:\\bin\\CLAUDE.EXE')).toBe('C:\\bin\\CLAUDE.EXE')
  })
})

describe('code-search tool lists', () => {
  // The deny list is not exhaustive (the tool set in `init` changes with the CLI version, the
  // allowlist is the real boundary), but **the two categories with the heaviest consequences must
  // be in it**: being able to modify the disk / run a shell, and being able to send what was read
  // outside the process — the latter matters most, because spec §5.2 measured that the registered
  // repositories contain plaintext committed secrets, and a tool that can send data out turns
  // "can be read" into "can be shipped out".
  it('the tools that are allowed are the read-only trio, and the deny list covers both categories: disk write/execution and exfiltration', () => {
    expect([...CODE_SEARCH_TOOLS]).toEqual(['Read', 'Grep', 'Glob'])
    expect([...CODE_SEARCH_DENIED_TOOLS]).toEqual(
      expect.arrayContaining(['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task']),
    )
    for (const exfiltrator of [
      'WebFetch',
      'WebSearch',
      'SendMessage',
      'PushNotification',
      'CronCreate',
      'CronDelete',
      'CronList',
    ]) {
      expect(CODE_SEARCH_DENIED_TOOLS as readonly string[]).toContain(exfiltrator)
    }
    // The two lists must not overlap — for a tool that is both allowed and denied, the behaviour
    // depends on the CLI's internal precedence, and that is not something we should rely on.
    for (const t of CODE_SEARCH_TOOLS) {
      expect(CODE_SEARCH_DENIED_TOOLS as readonly string[]).not.toContain(t)
    }
  })
})
