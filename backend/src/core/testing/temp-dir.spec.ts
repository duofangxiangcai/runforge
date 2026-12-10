import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pendingTempDirs, tempDir } from './temp-dir'

// The module registers its own `afterAll` at import, so it is defined before the one below and jest
// runs it first. The `afterAll` here therefore observes the state AFTER the helper's cleanup, which
// is the claim: the directories are gone once the file's tests are done. A leak fails this hook.
const handedOut: string[] = []

afterAll(() => {
  expect(handedOut.length).toBeGreaterThan(0)
  for (const dir of handedOut) {
    expect(fs.existsSync(dir)).toBe(false)
  }
  expect(pendingTempDirs()).toEqual([])
})

describe('tempDir', () => {
  it('creates an existing directory under os.tmpdir() with the requested prefix', () => {
    const dir = tempDir('spec-prefix-')
    handedOut.push(dir)
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    expect(dir.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true)
    expect(path.basename(dir).startsWith('spec-prefix-')).toBe(true)
  })

  it('hands out a distinct directory per call and keeps them across tests', () => {
    const a = tempDir()
    const b = tempDir()
    handedOut.push(a, b)
    expect(a).not.toBe(b)
    expect(pendingTempDirs()).toEqual(expect.arrayContaining([a, b]))
    fs.mkdirSync(path.join(a, 'nested'))
    fs.writeFileSync(path.join(a, 'nested', 'f.txt'), 'x')
  })
})
