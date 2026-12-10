import { isPreviewableImage, validateAttachments } from './attachment-rules'

const MB = 1024 * 1024

describe('validateAttachments', () => {
  it('accepts a small ordinary file', () => {
    expect(validateAttachments([{ fileName: 'notes.pdf', size: 12_000 }])).toEqual([])
  })

  it('rejects a file above the 10 MB per-file limit', () => {
    expect(validateAttachments([{ fileName: 'huge.zip', size: 11 * MB }])).toEqual([
      { kind: 'too-large', fileName: 'huge.zip', size: 11 * MB, limitBytes: 10 * MB },
    ])
  })

  it.each([NaN, Infinity, -1])(
    'rejects a file whose size is %p rather than letting it pass',
    (size) => {
      expect(validateAttachments([{ fileName: 'odd.bin', size }])).toEqual([
        { kind: 'too-large', fileName: 'odd.bin', size, limitBytes: 10 * MB },
      ])
    },
  )

  it('rejects the batch when it carries more than 5 files', () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ fileName: `shot-${i}.png`, size: 100 }))
    expect(validateAttachments(six)).toEqual([{ kind: 'too-many', got: 6, limit: 5 }])
  })

  it('rejects an executable regardless of how small it is', () => {
    expect(validateAttachments([{ fileName: 'payload.exe', size: 10 }])).toEqual([
      { kind: 'blocked-type', fileName: 'payload.exe', extension: 'exe' },
    ])
  })
})

// This file's own comment calls itself the boundary that counts, so this reads as an attack list and
// not as a happy path: every entry is a name that is stored and served as an executable while the
// blocklist looked the other way. `run.exe.` used to yield the empty extension and `run.exe ` used
// to yield `'exe '` — neither is in BLOCKED_EXTENSIONS, and both are an `.exe` on the way out.
describe('the extension blocklist survives a spelled-around filename', () => {
  const blocked = (fileName: string): boolean =>
    validateAttachments([{ fileName, size: 10 }]).some((p) => p.kind === 'blocked-type')

  it.each([
    // The canonical spelling, kept so a future narrowing is caught here too.
    'payload.exe',
    'payload.EXE',
    // Trailing dots. Windows drops them when it opens the file; this function used to drop the
    // extension instead.
    'payload.exe.',
    'payload.exe...',
    // Trailing whitespace of several kinds: space, tab, newline, carriage return, no-break space,
    // zero-width no-break space.
    'payload.exe ',
    'payload.exe\t',
    'payload.exe\n',
    'payload.exe\r\n',
    'payload.exe\u00a0',
    'payload.exe\ufeff',
    // The two combined, in both orders and repeated — the shape a script produces when it appends.
    'payload.exe. ',
    'payload.exe .',
    'payload.exe. . .',
    // Leading whitespace, which decides nothing on its own but must not disturb the answer.
    '  payload.exe',
    // Trailing control characters. A NUL or a control byte truncates the name in a C-based server
    // or a header, so the served file is again `payload.exe`.
    'payload.exe\u0000',
    'payload.exe\u0001',
    // A trailing Unicode dot: U+FF0E FULLWIDTH FULL STOP is not an ASCII `.`, so nothing stripped
    // it and the extension came out with the fullwidth dot still attached. NFKC folds it back.
    // Written as escapes, not as the glyph, so the repo's English-only hook has nothing to read.
    'payload.exe\uff0e',
    // Fullwidth letters in the extension itself (U+FF45 U+FF58 U+FF45), the same fold in the other
    // direction.
    'payload.\uff45\uff58\uff45',
    // The rest of the blocklist, so the fix is not proven on one entry.
    'setup.msi. ',
    'go.bat ',
    'go.cmd.',
    'x.ps1\u00a0',
    'x.sh.',
    'x.jar ',
    'x.dll.',
    'x.app ',
    'x.deb.',
    'x.rpm ',
    'x.com.',
    'x.scr ',
  ])('blocks %j', (fileName) => {
    expect(blocked(fileName)).toBe(true)
  })

  it.each([
    // No dot at all is no extension, not the whole name as one.
    'exe',
    'Makefile',
    // A name that is only dots and whitespace has no extension either, and must not throw.
    '.',
    '...',
    '   ',
    '',
    // Ordinary evidence, which is what this field is for.
    'notes.pdf',
    'trace.log.',
    'screenshot.png ',
    // The blocked word inside the stem is not the extension.
    'exe.txt',
    'about-exe.pdf',
  ])('lets %j through', (fileName) => {
    expect(blocked(fileName)).toBe(false)
  })

  // The same normalisation decides whether the UI renders a thumbnail, so it has to answer the
  // padded spelling the same way. `svg` stays off the list for the reason given in the source.
  it('normalises for the previewable-image decision too', () => {
    expect(isPreviewableImage('shot.png ')).toBe(true)
    expect(isPreviewableImage('shot.PNG.')).toBe(true)
    expect(isPreviewableImage('shot.\uff50\uff4e\uff47')).toBe(true)
    expect(isPreviewableImage('markup.svg')).toBe(false)
    expect(isPreviewableImage('markup.svg ')).toBe(false)
    expect(isPreviewableImage('png')).toBe(false)
  })

  // Fix round 1, finding 3. The trailing-noise strip is anchored at the end of the string, so it
  // only ever defended the harmless placement. A control character EMBEDDED in the name is the
  // canonical version of the attack: `evil.exe\u0000.png` reads as a `.png` here while any consumer
  // that truncates at the NUL — a C-based server, a `Content-Disposition` header — stores and serves
  // `evil.exe`. The newline and CRLF forms are the header-splitting shape this file's own comment
  // already names.
  it.each([
    'evil.exe\u0000.png',
    'evil.exe\u0000.txt',
    'evil.exe\n.png',
    'evil.exe\r\n.txt',
    'evil.exe\u0001.pdf',
    'evil.msi\u0000.jpg',
    'evil.sh\u0000.log',
    // The truncating consumer is only half of it: one that carries the control character through,
    // or strips it, sees the OTHER end of the name. Both readings have to be clear.
    'notes.pdf\u0000.exe',
    'notes.pdf\n.bat',
  ])('blocks %j, which a truncating consumer serves as an executable', (fileName) => {
    expect(
      validateAttachments([{ fileName, size: 10 }]).some((p) => p.kind === 'blocked-type'),
    ).toBe(true)
  })

  it.each([
    // A control character in a name whose every reading is harmless stays harmless.
    'report\u0000.pdf',
    'report\n2026.pdf',
    'notes.pdf\u0000.txt',
  ])('still lets %j through', (fileName) => {
    expect(
      validateAttachments([{ fileName, size: 10 }]).some((p) => p.kind === 'blocked-type'),
    ).toBe(false)
  })

  // The preview decision reads the same candidates: a name that is an executable under one reading
  // must not be rendered as a thumbnail under the other.
  it('refuses to preview a name that hides an executable behind a control character', () => {
    expect(isPreviewableImage('evil.exe\u0000.png')).toBe(false)
    expect(isPreviewableImage('evil.exe\n.png')).toBe(false)
    expect(isPreviewableImage('shot.png')).toBe(true)
  })

  // The report is about the extension, not the other two limits: a padded name still has to reach
  // the size and count checks unchanged, and the problem it reports names the file as it arrived.
  it('reports the blocked file under the name it was uploaded with', () => {
    expect(validateAttachments([{ fileName: 'payload.exe. ', size: 10 }])).toEqual([
      { kind: 'blocked-type', fileName: 'payload.exe. ', extension: 'exe' },
    ])
  })
})
