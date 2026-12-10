import * as fs from 'node:fs'
import * as path from 'node:path'
import { startBridgeMock } from './bridge-mock'
import { tempDir } from './temp-dir'
import { waitUntil } from './wait-until'

function put(dir: string, id: string): void {
  const req = {
    id,
    model: 'haiku',
    system: 's',
    user: 'u',
    responseFormat: null,
    purpose: null,
    deadline: '2099-01-01T00:00:00Z',
  }
  fs.writeFileSync(path.join(dir, 'requests', `${id}.json`), JSON.stringify(req))
}

describe('bridge mock', () => {
  it('answers request files, records them, and caps concurrency', async () => {
    const dir = tempDir()
    const mock = startBridgeMock(dir, {
      concurrency: 2,
      delayMs: 30,
      pollMs: 5,
      answer: (r) => `re:${r.id}`,
    })
    try {
      for (const id of ['a', 'b', 'c', 'd']) put(dir, id)
      await waitUntil(() => fs.existsSync(path.join(dir, 'responses', 'd.done')), 'last answer')
      expect(fs.readFileSync(path.join(dir, 'responses', 'c.txt'), 'utf8')).toBe('re:c')
      expect(mock.requests.map((r) => r.id).sort()).toEqual(['a', 'b', 'c', 'd'])
      expect(mock.peak()).toBe(2)
      expect(fs.existsSync(path.join(dir, 'claimed', 'a'))).toBe(true)
    } finally {
      mock.stop()
    }
  })
})
