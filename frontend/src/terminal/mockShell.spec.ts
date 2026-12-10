import { describe, expect, it } from 'vitest'
import { newMockFs, runCommand } from './mockShell'
import { fallbackT } from './translate'

describe('mock shell', () => {
  it('pwd / whoami are deterministic', () => {
    const fs = newMockFs()
    expect(runCommand(fs, 'pwd').output).toBe('/home/wang')
    expect(runCommand(fs, 'whoami').output).toBe('wang')
  })

  it('ls lists the cwd contents', () => {
    const fs = newMockFs()
    const out = runCommand(fs, 'ls').output
    expect(out).toContain('README.md')
    expect(out).toContain('notes.txt')
  })

  it('cd changes directory and rejects an unknown one', () => {
    let fs = newMockFs()
    const ok = runCommand(fs, 'cd /etc')
    fs = ok.fs
    expect(fs.cwd).toBe('/etc')
    expect(runCommand(fs, 'cat hostname').output).toBe('workbench-mock')
    expect(runCommand(fs, 'cd /nope', fallbackT).output).toBe(
      fallbackT('terminal.mock.cdNoDir', { arg: '/nope' }),
    )
  })

  it('cat reads a file and reports a missing one', () => {
    const fs = newMockFs()
    expect(runCommand(fs, 'cat README.md', fallbackT).output).toBe(
      fallbackT('terminal.mock.readme'),
    )
    expect(runCommand(fs, 'cat ghost', fallbackT).output).toBe(
      fallbackT('terminal.mock.catNoFile', { arg: 'ghost' }),
    )
  })

  it('cat names a missing operand and a directory operand accurately', () => {
    const fs = newMockFs()
    expect(runCommand(fs, 'cat', fallbackT).output).toBe(fallbackT('terminal.mock.catNoOperand'))
    expect(runCommand(fs, 'cat /etc', fallbackT).output).toBe(
      fallbackT('terminal.mock.catIsDirectory', { arg: '/etc' }),
    )
  })

  it('cd with no argument returns to the home directory', () => {
    const fs = runCommand(newMockFs(), 'cd /etc').fs
    expect(runCommand(fs, 'cd').fs.cwd).toBe('/home/wang')
  })

  it('exit signals session close; unknown commands are reported', () => {
    const fs = newMockFs()
    expect(runCommand(fs, 'exit').exit).toBe(true)
    expect(runCommand(fs, 'frobnicate', fallbackT).output).toBe(
      fallbackT('terminal.mock.commandNotFound', { cmd: 'frobnicate' }),
    )
  })

  it('help prints the localized command catalogue', () => {
    expect(runCommand(newMockFs(), 'help', fallbackT).output).toBe(fallbackT('terminal.mock.help'))
  })

  it('clear signals a screen clear', () => {
    expect(runCommand(newMockFs(), 'clear').cleared).toBe(true)
  })
})
