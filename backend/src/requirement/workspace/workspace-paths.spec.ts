import {
  BLOCKED_ATTACHMENT_EXT,
  isBlockedAttachment,
  isExpired,
  repoSlug,
  safeAttachmentName,
  uniqueSlug,
} from './workspace-paths'

describe('repoSlug', () => {
  it('flattens the project path and drops the .git suffix', () => {
    expect(repoSlug('https://gitlab.example.com/workbench-demo/ai-workbench.git')).toBe(
      'workbench-demo-ai-workbench',
    )
  })

  it('keeps nested subgroups distinguishable', () => {
    expect(repoSlug('https://g/a/b/c')).toBe('a-b-c')
  })

  it('never yields a path separator or a traversal segment', () => {
    expect(repoSlug('https://g/../../etc/passwd')).not.toMatch(/[/\\]/)
    expect(repoSlug('https://g/../../etc/passwd')).not.toContain('..')
  })

  it('falls back to a fixed name for an unparseable url', () => {
    expect(repoSlug('not a url')).toBe('repo')
  })
})

describe('uniqueSlug', () => {
  it('returns the base when free', () => {
    expect(uniqueSlug('api', [])).toBe('api')
  })

  it('suffixes until free', () => {
    expect(uniqueSlug('api', ['api', 'api-2'])).toBe('api-3')
  })
})

describe('safeAttachmentName', () => {
  it('keeps a plain name', () => {
    expect(safeAttachmentName('原型图.png')).toBe('原型图.png')
  })

  it('strips any directory part', () => {
    expect(safeAttachmentName('a/b/c.png')).toBe('c.png')
    expect(safeAttachmentName('a\\b\\c.png')).toBe('c.png')
  })

  it('rejects traversal and empty names', () => {
    expect(safeAttachmentName('..')).toBeNull()
    expect(safeAttachmentName('../../etc/passwd')).toBe('passwd')
    expect(safeAttachmentName('   ')).toBeNull()
    expect(safeAttachmentName('')).toBeNull()
  })

  it('rejects control characters', () => {
    expect(safeAttachmentName(`a${String.fromCharCode(0)}b.png`)).toBeNull()
  })
})

describe('isBlockedAttachment', () => {
  it('blocks the binary office containers the CLI cannot open', () => {
    for (const ext of BLOCKED_ATTACHMENT_EXT) {
      expect(isBlockedAttachment(`spec${ext}`)).toBe(true)
      expect(isBlockedAttachment(`SPEC${ext.toUpperCase()}`)).toBe(true)
    }
  })

  it('allows what the CLI reads natively', () => {
    for (const name of ['a.pdf', 'a.png', 'a.md', 'a.html', 'a.txt', 'a.ts']) {
      expect(isBlockedAttachment(name)).toBe(false)
    }
  })
})

describe('isExpired', () => {
  const ttl = 24 * 60 * 60 * 1000
  it('is false inside the ttl', () => {
    expect(isExpired('2026-08-03T00:00:00.000Z', Date.parse('2026-08-03T23:00:00.000Z'), ttl)).toBe(
      false,
    )
  })

  it('is true past the ttl', () => {
    expect(isExpired('2026-08-03T00:00:00.000Z', Date.parse('2026-08-04T01:00:00.000Z'), ttl)).toBe(
      true,
    )
  })

  // An unparseable timestamp = orphan directory, must be reclaimed, not treated as forever fresh.
  it('treats an unparseable timestamp as expired', () => {
    expect(isExpired('not-a-date', Date.now(), ttl)).toBe(true)
  })
})
