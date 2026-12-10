import { readChangeSet } from './change-set'

const answer = (value: unknown): string => JSON.stringify(value)

describe('readChangeSet', () => {
  it('reads a write piece and a removal piece', () => {
    const raw = answer({
      pieces: [
        { kind: 'write', path: 'guidelines/node.md', content: '# Node\n' },
        { kind: 'remove', path: 'notes/old.md', lines: ['a stale sentence'] },
      ],
    })
    expect(readChangeSet(raw)).toEqual({
      kind: 'read',
      set: {
        pieces: [
          { kind: 'write', path: 'guidelines/node.md', content: '# Node\n' },
          { kind: 'remove', path: 'notes/old.md', lines: ['a stale sentence'] },
        ],
        // An answer with no notes has no notes, rather than the field being absent: every reader
        // downstream asks the list how long it is.
        notes: [],
      },
    })
  })

  it('reads JSON that arrived inside a fenced block', () => {
    const raw =
      '```json\n' + answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] }) + '\n```'
    expect(readChangeSet(raw).kind).toBe('read')
  })

  // A fence with no language tag is the same formatting habit as the one above, and refusing it
  // costs a whole authoring round over a backtick. It is still ONE fenced block and nothing else, so
  // "the answer must BE JSON" is untouched.
  it('reads JSON inside a fence that names no language', () => {
    const raw = [
      '```',
      answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] }),
      '```',
    ].join('\n')
    expect(readChangeSet(raw).kind).toBe('read')
  })

  // MEASURED twice in one flow, at 105 and 228 seconds: one sentence in front of a well formed
  // fenced change set ended the request `unavailable`. A fence is a gesture the model made around a
  // whole answer and it has an end as well as a start, so a sentence beside it cannot become one of
  // its fields; the round it used to cost is the whole authoring round.
  it('reads a fenced change set that arrived behind a sentence of prose', () => {
    const raw = [
      'I could not read the two placeholder files, so I left them alone.',
      '```json',
      answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] }),
      '```',
    ].join('\n')

    expect(readChangeSet(raw)).toMatchObject({
      kind: 'read',
      set: { pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] },
    })
  })

  it('reads a fenced change set with a sentence after it', () => {
    const raw = [
      '```json',
      answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] }),
      '```',
      'Let me know if you want the removal as well.',
    ].join('\n')

    expect(readChangeSet(raw).kind).toBe('read')
  })

  // The regression the widening could have caused. A change set writes WHOLE PAGES, and a page
  // carries fenced code of its own, so the block that closes the answer is the last fence and not
  // the first one inside it.
  it('reads a fenced change set whose page content carries its own fence', () => {
    const content = '# Deploy\n\n```bash\nnpm run deploy\n```\n'
    const raw = [
      'Here it is.',
      '```json',
      answer({ pieces: [{ kind: 'write', path: 'a.md', content }] }),
      '```',
    ].join('\n')

    expect(readChangeSet(raw)).toMatchObject({
      kind: 'read',
      set: { pieces: [{ kind: 'write', path: 'a.md', content }] },
    })
  })

  // WHAT STAYS REFUSED, and it is the half `review-verdict.ts` argues about: reading past prose to
  // find BRACES. The model made no formatting gesture here, the braces have no end of their own, and
  // a sentence that says the opposite of the object beside it would be thrown away by a reader that
  // went looking for them.
  it('refuses an object found in prose with no fence around it', () => {
    const raw =
      'I cannot make this change. If I could, it would be ' +
      answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }] }) +
      ' but I will not.'

    expect(readChangeSet(raw)).toMatchObject({ kind: 'unreadable' })
  })

  // MEASURED: two rounds of feedback in a row came back "the answer is not JSON carrying a pieces
  // array", and there was no way to tell prose from a truncated answer from a fence nobody handles.
  // The detail carries the start of what arrived and how long it was, which separates all three.
  it('says what arrived when it cannot read the answer', () => {
    const read = readChangeSet('Sure! Here is the change set you asked for.')

    expect(read.kind).toBe('unreadable')
    if (read.kind !== 'unreadable') throw new Error('unreachable')
    expect(read.detail).toContain('Sure! Here is the change set')
    expect(read.detail).toContain('43 characters')
  })

  it('cuts a long answer rather than putting the whole page in a detail', () => {
    const read = readChangeSet('x'.repeat(4000))

    expect(read.kind).toBe('unreadable')
    if (read.kind !== 'unreadable') throw new Error('unreachable')
    expect(read.detail.length).toBeLessThan(500)
    expect(read.detail).toContain('4000')
  })

  it('refuses an answer that is not JSON at all', () => {
    const read = readChangeSet('I changed guidelines/node.md for you.')
    expect(read).toMatchObject({ kind: 'unreadable' })
    expect(read.kind === 'unreadable' && read.detail).toContain('JSON')
  })

  // ITS OWN KIND and not `unreadable`, since 2026-09-18. The answer was read perfectly well; what
  // it says is that there is nothing to change, which the caller reports to the person as an answer
  // rather than as a failure of anything.
  it('answers nothing-to-write for a set that names no piece, because that is not a change', () => {
    expect(readChangeSet(answer({ pieces: [] }))).toMatchObject({
      kind: 'nothing-to-write',
      detail: 'the change set names no piece, so it changes nothing',
    })
  })

  it('refuses a piece with no path', () => {
    const read = readChangeSet(answer({ pieces: [{ kind: 'write', content: 'x' }] }))
    expect(read).toMatchObject({ kind: 'unreadable' })
    expect(read.kind === 'unreadable' && read.detail).toContain('path')
  })

  it('refuses a piece whose path is an empty string', () => {
    const raw = answer({ pieces: [{ kind: 'write', path: '   ', content: 'x' }] })
    expect(readChangeSet(raw)).toMatchObject({ kind: 'unreadable' })
  })

  it('refuses a removal that names no line', () => {
    const read = readChangeSet(answer({ pieces: [{ kind: 'remove', path: 'a.md', lines: [] }] }))
    expect(read).toMatchObject({ kind: 'unreadable' })
    expect(read.kind === 'unreadable' && read.detail).toContain('line')
  })

  it('refuses a removal whose lines are not strings', () => {
    const raw = answer({ pieces: [{ kind: 'remove', path: 'a.md', lines: [3] }] })
    expect(readChangeSet(raw)).toMatchObject({ kind: 'unreadable' })
  })

  it('refuses a path that climbs out of the wiki', () => {
    const raw = answer({ pieces: [{ kind: 'write', path: '../../etc/passwd', content: 'x' }] })
    const read = readChangeSet(raw)
    expect(read).toMatchObject({ kind: 'unreadable' })
    expect(read.kind === 'unreadable' && read.detail).toContain('../../etc/passwd')
  })

  it('refuses an absolute path and a drive letter', () => {
    expect(
      readChangeSet(answer({ pieces: [{ kind: 'write', path: '/a.md', content: 'x' }] })),
    ).toMatchObject({
      kind: 'unreadable',
    })
    expect(
      readChangeSet(answer({ pieces: [{ kind: 'write', path: 'C:/a.md', content: 'x' }] })),
    ).toMatchObject({ kind: 'unreadable' })
  })

  it('refuses a backslash, which is part of a name and not a separator', () => {
    const raw = answer({ pieces: [{ kind: 'write', path: 'guidelines\\node.md', content: 'x' }] })
    expect(readChangeSet(raw)).toMatchObject({ kind: 'unreadable' })
  })

  it('refuses a kind it does not know, rather than guessing which one was meant', () => {
    const raw = answer({ pieces: [{ kind: 'rename', path: 'a.md', content: 'x' }] })
    expect(readChangeSet(raw)).toMatchObject({ kind: 'unreadable' })
  })

  // MEASURED against the compiled tree before the guard existed: both of these resolved to a real
  // file inside the clone and no guard on the way refused them, while `../escape.md` was refused.
  // A hook and a repository config, written by a model, into a directory git never puts in a diff,
  // so the piece would have reached no mechanical check, no doc reviewer and no confirmation.
  it.each([
    ['.git/hooks/pre-push', 'a hook that runs on the next git call in the clone'],
    ['.git/config', 'the file that names the programs git runs'],
  ])('refuses %s, which is git own directory and never a page', (path) => {
    const read = readChangeSet(answer({ pieces: [{ kind: 'write', path, content: 'x' }] }))
    expect(read).toMatchObject({ kind: 'unreadable', parsed: true })
    // The refusal names WHICH path and WHY, like every other one in this reader: a model that gets
    // "piece 1 is bad" back cannot tell which of its pieces to write differently.
    expect(read.kind === 'unreadable' && read.detail).toContain(path)
    expect(read.kind === 'unreadable' && read.detail).toContain('.git')
  })

  it('refuses the spellings of .git a Windows path would still open', () => {
    // Case, because `.GIT` and `.Git` are the same directory on Windows and on macOS; the trailing
    // dot and space, because Win32 strips them before the name reaches the disk; `git~1`, the 8.3
    // alias NTFS keeps; the stream syntax, which names the directory through NTFS; and any depth,
    // because a `.git` deeper down is a repository of its own and a `.git` FILE there is a gitlink.
    for (const path of [
      '.GIT/config',
      '.Git/hooks/pre-push',
      '.git./config',
      '.git /config',
      'git~1/config',
      '.git::$INDEX_ALLOCATION/config',
      'guidelines/.git/config',
      'a/b/.git',
    ]) {
      expect(
        readChangeSet(answer({ pieces: [{ kind: 'write', path, content: 'x' }] })),
      ).toMatchObject({ kind: 'unreadable' })
    }
  })

  it('still reads a page whose name merely starts with .git', () => {
    // `.gitignore` and `.gitattributes` are ordinary files: they appear in a diff like any page and
    // neither names a program without a `.git/config` to name it in. Refusing them would be a rule
    // about wiki content, which is not this guard's business.
    const raw = answer({ pieces: [{ kind: 'write', path: '.gitignore', content: '*.tmp\n' }] })
    expect(readChangeSet(raw)).toMatchObject({ kind: 'read' })
  })
})

// The channel that keeps a remark from taking the change down with it. MEASURED: an authoring round
// opened with "I could not read the two placeholder files" and 8576 characters of good change set
// were lost to that one sentence.
describe('the notes channel', () => {
  it('reads what the agent wanted to say beside the change', () => {
    const raw = answer({
      pieces: [{ kind: 'write', path: 'a.md', content: 'x' }],
      notes: ['I could not read b.md, so I left it alone.', '  '],
    })

    const read = readChangeSet(raw)

    expect(read.kind === 'read' && read.set.notes).toEqual([
      'I could not read b.md, so I left it alone.',
    ])
  })

  it('takes a single string, because that is what one remark looks like', () => {
    const raw = answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }], notes: 'one' })
    expect(readChangeSet(raw).kind === 'read' && readChangeSet(raw)).toMatchObject({
      set: { notes: ['one'] },
    })
  })

  // The refusal is where the remark is worth most: the harness is about to report that nothing
  // changed, and the agent is holding the reason.
  it('carries the notes on a set that names no piece', () => {
    const raw = answer({
      pieces: [],
      notes: ['Every sentence you asked me to remove is already gone from the page.'],
    })

    // No `parsed` flag on this member, and that is the point of it being one: the flag exists to
    // tell the caller whether asking again could help, and here there is nothing to ask again for.
    // The caller retries a shape and never a judgement, so this answer is reported as it stands.
    expect(readChangeSet(raw)).toEqual({
      kind: 'nothing-to-write',
      detail: 'the change set names no piece, so it changes nothing',
      notes: ['Every sentence you asked me to remove is already gone from the page.'],
    })
  })

  it('carries the notes on a refusal of one piece', () => {
    const raw = answer({
      pieces: [{ kind: 'write', path: '../../etc/passwd', content: 'x' }],
      notes: ['I put it outside the wiki on purpose.'],
    })

    expect(readChangeSet(raw)).toMatchObject({
      kind: 'unreadable',
      notes: ['I put it outside the wiki on purpose.'],
    })
  })

  // Absent rather than empty, the same shape the draft view uses: a key present with an empty list
  // reads as "it had something to say", which is one inference too many.
  it('leaves the notes off a refusal of an answer that carried none', () => {
    const read = readChangeSet(answer({ pieces: [] }))
    expect(read.kind === 'nothing-to-write' && 'notes' in read).toBe(false)
  })

  // There are none when nothing parsed: the notes are a field of the object, so recovering them
  // means recovering the JSON.
  it('carries no notes when the answer was never JSON', () => {
    const read = readChangeSet('I changed guidelines/node.md for you.')
    expect(read.kind === 'unreadable' && 'notes' in read).toBe(false)
  })

  // The flag the caller retries on. An answer that never parsed is a shape the model can write
  // again; one that parsed is a judgement, and asking it again would only buy an invented change.
  it('says whether anything parsed before the refusal', () => {
    expect(readChangeSet('I changed guidelines/node.md for you.')).toMatchObject({ parsed: false })
    // A piece the reader turned down: the object parsed, and what refused it is a judgement about
    // what the answer said. The empty set no longer reaches this flag at all, because it leaves by
    // `nothing-to-write` and nothing about it is a refusal.
    const named = answer({ pieces: [{ kind: 'write', path: '../../etc/passwd', content: 'x' }] })
    expect(readChangeSet(named)).toMatchObject({ kind: 'unreadable', parsed: true })
  })

  // Never a refusal. A model that puts a remark in the wrong shape has still produced a change set,
  // and refusing it over the remark would be the lost round again by another route.
  it.each([[42], [{ note: 'x' }], [null]])(
    'drops a note shaped like %p without refusing',
    (bad) => {
      const raw = answer({ pieces: [{ kind: 'write', path: 'a.md', content: 'x' }], notes: [bad] })
      const read = readChangeSet(raw)
      expect(read.kind).toBe('read')
      expect(read.kind === 'read' && read.set.notes).toEqual([])
    },
  )
})
