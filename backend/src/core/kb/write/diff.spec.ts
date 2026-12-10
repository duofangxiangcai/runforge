import { characterDeltasOf, MalformedPatchError, parseUnifiedDiff, removedLinesOf } from './diff'

// Fixtures are line arrays and never template literals: in a unified diff a leading space IS syntax
// (it marks a context line), so an editor or a formatter that re-indents a block would change the
// patch without changing anything a reader of the test can see.
const patch = (...lines: string[]): string => `${lines.join('\n')}\n`

describe('parseUnifiedDiff', () => {
  it('returns no files for an empty patch', () => {
    expect(parseUnifiedDiff('')).toEqual([])
  })

  it('returns no files for a whitespace-only patch', () => {
    expect(parseUnifiedDiff('   \n\n\t\n')).toEqual([])
  })

  it('reads path and counts of a modified file, counting neither headers nor context lines', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/notes.md b/docs/l5/notes.md',
        'index 1111111..2222222 100644',
        '--- a/docs/l5/notes.md',
        '+++ b/docs/l5/notes.md',
        '@@ -1,3 +1,4 @@',
        ' context',
        '-gone',
        '+new one',
        '+new two',
        ' tail',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l5/notes.md', kind: 'modified', addedLines: 2, removedLines: 1 },
    ])
  })

  it('takes the path from the diff --git header when the section carries no ---/+++ lines', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/notes.md b/docs/l5/notes.md',
        'old mode 100644',
        'new mode 100755',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l5/notes.md', kind: 'modified', addedLines: 0, removedLines: 0 },
    ])
  })

  it('resolves a diff --git header whose single path contains spaces', () => {
    const files = parseUnifiedDiff(
      patch('diff --git a/docs/my page.md b/docs/my page.md', 'old mode 100644', 'new mode 100755'),
    )
    expect(files.map((f) => f.path)).toEqual(['docs/my page.md'])
  })

  it('reports a new file as added', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/fresh.md b/docs/l5/fresh.md',
        'new file mode 100644',
        'index 0000000..3333333',
        '--- /dev/null',
        '+++ b/docs/l5/fresh.md',
        '@@ -0,0 +1,2 @@',
        '+one',
        '+two',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l5/fresh.md', kind: 'added', addedLines: 2, removedLines: 0 },
    ])
  })

  it('reports a section as added on --- /dev/null even without a new file mode line', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/fresh.md b/docs/l5/fresh.md',
        '--- /dev/null',
        '+++ b/docs/l5/fresh.md',
        '@@ -0,0 +1 @@',
        '+one',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l5/fresh.md', kind: 'added', addedLines: 1, removedLines: 0 },
    ])
  })

  it('reports a deleted file as removed', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l2/rule.md b/docs/l2/rule.md',
        'deleted file mode 100644',
        'index 3333333..0000000',
        '--- a/docs/l2/rule.md',
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-one',
        '-two',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l2/rule.md', kind: 'removed', addedLines: 0, removedLines: 2 },
    ])
  })

  it('reports a section as removed on +++ /dev/null even without a deleted file mode line', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l2/rule.md b/docs/l2/rule.md',
        '--- a/docs/l2/rule.md',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-one',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l2/rule.md', kind: 'removed', addedLines: 0, removedLines: 1 },
    ])
  })

  it('splits a rename into a removal of the old page and an addition of the new one', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l2/old.md b/docs/l2/new.md',
        'similarity index 100%',
        'rename from docs/l2/old.md',
        'rename to docs/l2/new.md',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l2/old.md', kind: 'removed', addedLines: 0, removedLines: 0 },
      { path: 'docs/l2/new.md', kind: 'added', addedLines: 0, removedLines: 0 },
    ])
  })

  it('splits a rename with hunks too, and puts the body counts on the page that survives', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l2/old.md b/docs/l2/new.md',
        'similarity index 62%',
        'rename from docs/l2/old.md',
        'rename to docs/l2/new.md',
        '@@ -1,2 +1,2 @@ a section heading',
        ' keep',
        '-old',
        '+new',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l2/old.md', kind: 'removed', addedLines: 0, removedLines: 0 },
      { path: 'docs/l2/new.md', kind: 'added', addedLines: 1, removedLines: 1 },
    ])
  })

  it('reports a copy as an addition of the target only, leaving the untouched source out', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/a.md b/docs/l5/b.md',
        'similarity index 100%',
        'copy from docs/l5/a.md',
        'copy to docs/l5/b.md',
      ),
    )
    expect(files).toEqual([{ path: 'docs/l5/b.md', kind: 'added', addedLines: 0, removedLines: 0 }])
  })

  it('excludes the no-newline marker from the counts, wherever it sits', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/docs/l5/notes.md b/docs/l5/notes.md',
        '--- a/docs/l5/notes.md',
        '+++ b/docs/l5/notes.md',
        '@@ -1 +1 @@',
        '-old',
        '\\ No newline at end of file',
        '+new',
        '\\ No newline at end of file',
      ),
    )
    expect(files).toEqual([
      { path: 'docs/l5/notes.md', kind: 'modified', addedLines: 1, removedLines: 1 },
    ])
  })

  it('unquotes a quoted path with a tab escape and strips exactly one prefix', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git "a/docs/tab\\there.md" "b/docs/tab\\there.md"',
        '--- "a/docs/tab\\there.md"',
        '+++ "b/docs/tab\\there.md"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ),
    )
    expect(files.map((f) => f.path)).toEqual(['docs/tab\there.md'])
  })

  it('decodes octal escapes in a quoted path as UTF-8 bytes', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git "a/docs/\\303\\244rger.md" "b/docs/\\303\\244rger.md"',
        '--- "a/docs/\\303\\244rger.md"',
        '+++ "b/docs/\\303\\244rger.md"',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ),
    )
    expect(files.map((f) => f.path)).toEqual(['docs/\u00e4rger.md'])
  })

  it('decodes the quote and backslash escapes of a quoted path', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git "a/docs/say \\"hi\\".md" "b/docs/say \\"hi\\".md"',
        'old mode 100644',
        'new mode 100755',
      ),
    )
    expect(files.map((f) => f.path)).toEqual(['docs/say "hi".md'])
  })

  it('strips exactly one a/ prefix, so a page really living under a/ keeps its directory', () => {
    const files = parseUnifiedDiff(
      patch(
        'diff --git a/a/b.md b/a/b.md',
        '--- a/a/b.md',
        '+++ b/a/b.md',
        '@@ -1 +1 @@',
        '-x',
        '+y',
      ),
    )
    expect(files.map((f) => f.path)).toEqual(['a/b.md'])
  })

  it('keeps the order of the patch, and repeats it', () => {
    const input = patch(
      'diff --git a/z.md b/z.md',
      '--- a/z.md',
      '+++ b/z.md',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/m.md b/m.md',
      'deleted file mode 100644',
      '--- a/m.md',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-a',
      'diff --git a/a.md b/a.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/a.md',
      '@@ -0,0 +1 @@',
      '+a',
    )
    expect(parseUnifiedDiff(input).map((f) => `${f.kind}:${f.path}`)).toEqual([
      'modified:z.md',
      'removed:m.md',
      'added:a.md',
    ])
    expect(parseUnifiedDiff(input)).toEqual(parseUnifiedDiff(input))
  })

  it('reads a patch with CRLF line endings', () => {
    const files = parseUnifiedDiff(
      ['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -1 +1 @@', '-a', '+b', ''].join(
        '\r\n',
      ),
    )
    expect(files).toEqual([{ path: 'x.md', kind: 'modified', addedLines: 1, removedLines: 1 }])
  })

  describe('fails closed', () => {
    it('throws on a diff --git header whose paths cannot be resolved, naming the line', () => {
      let caught: unknown
      try {
        parseUnifiedDiff(patch('diff --git nonsense'))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(MalformedPatchError)
      expect((caught as Error).name).toBe('MalformedPatchError')
      expect((caught as Error).message).toContain('diff --git nonsense')
    })

    it('throws on a diff --git header whose two spaced paths are ambiguous', () => {
      expect(() => parseUnifiedDiff(patch('diff --git a/x b/y b/y', 'old mode 100644'))).toThrow(
        MalformedPatchError,
      )
    })

    it('throws on a body line that appears before any file header', () => {
      expect(() => parseUnifiedDiff(patch('+sneaky line'))).toThrow(MalformedPatchError)
      expect(() => parseUnifiedDiff(patch('-sneaky line'))).toThrow(MalformedPatchError)
      expect(() => parseUnifiedDiff(patch('@@ -1 +1 @@', '+sneaky line'))).toThrow(
        MalformedPatchError,
      )
    })

    it('throws on a unified diff that carries no diff --git section at all', () => {
      expect(() =>
        parseUnifiedDiff(patch('--- a/x.md', '+++ b/x.md', '@@ -1 +1 @@', '-a', '+b')),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a malformed hunk header', () => {
      expect(() =>
        parseUnifiedDiff(
          patch('diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -x +1 @@', '+a'),
        ),
      ).toThrow(MalformedPatchError)
      expect(() =>
        parseUnifiedDiff(
          patch('diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -1,1 +1,1', '+a'),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a hunk that ends before the lines its header declares', () => {
      expect(() =>
        parseUnifiedDiff(
          patch(
            'diff --git a/x.md b/x.md',
            '--- a/x.md',
            '+++ b/x.md',
            '@@ -1,3 +1,3 @@',
            ' one',
            '-two',
          ),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a body line beyond the counts the hunk header declares', () => {
      expect(() =>
        parseUnifiedDiff(
          patch(
            'diff --git a/x.md b/x.md',
            '--- a/x.md',
            '+++ b/x.md',
            '@@ -1 +1 @@',
            '-a',
            '+b',
            '+c',
          ),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on an unknown metadata line rather than skipping it', () => {
      expect(() =>
        parseUnifiedDiff(patch('diff --git a/x.md b/x.md', 'unheard-of header 42')),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a rename that names only one of its two ends', () => {
      expect(() =>
        parseUnifiedDiff(
          patch('diff --git a/old.md b/new.md', 'similarity index 90%', 'rename from old.md'),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a binary patch, which no check can read as a page', () => {
      expect(() =>
        parseUnifiedDiff(
          patch(
            'diff --git a/docs/logo.png b/docs/logo.png',
            'new file mode 100644',
            'index 0000000..4444444',
            'GIT binary patch',
            'literal 8',
            'zc$@a>0000',
          ),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on a binary difference reported without a payload', () => {
      expect(() =>
        parseUnifiedDiff(
          patch(
            'diff --git a/docs/logo.png b/docs/logo.png',
            'index 4444444..5555555 100644',
            'Binary files a/docs/logo.png and b/docs/logo.png differ',
          ),
        ),
      ).toThrow(MalformedPatchError)
    })

    it('throws on an unterminated quoted path', () => {
      expect(() => parseUnifiedDiff(patch('diff --git "a/x.md b/x.md'))).toThrow(
        MalformedPatchError,
      )
    })

    // The most important case in this file: the patch is applied mechanically later, so a path that
    // leaves the wiki checkout is a write to somewhere nobody confirmed and nobody classified.
    it.each([
      [
        'a relative escape in the header',
        patch('diff --git a/../../etc/passwd b/../../etc/passwd', 'old mode 100644'),
      ],
      [
        'a relative escape in the +++ line',
        patch(
          'diff --git a/docs/x.md b/docs/x.md',
          '--- a/docs/x.md',
          '+++ b/../../etc/passwd',
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ),
      ],
      [
        'a .. segment in the middle of the path',
        patch('diff --git a/docs/../../etc/passwd b/docs/../../etc/passwd', 'old mode 100644'),
      ],
      [
        'an absolute posix path',
        patch('diff --git a//etc/passwd b//etc/passwd', 'old mode 100644'),
      ],
      [
        'a windows drive letter',
        patch('diff --git a/C:/Windows/system.ini b/C:/Windows/system.ini', 'old mode 100644'),
      ],
      [
        'a rename target outside the wiki',
        patch(
          'diff --git a/docs/x.md b/docs/y.md',
          'similarity index 100%',
          'rename from docs/x.md',
          'rename to ../../etc/passwd',
        ),
      ],
      ['an empty path once the prefix is gone', patch('diff --git a/ b/', 'old mode 100644')],
    ])('refuses %s', (_name, input) => {
      expect(() => parseUnifiedDiff(input)).toThrow(MalformedPatchError)
      expect(() => parseUnifiedDiff(input)).toThrow(/escapes the repository|not a repository path/)
    })

    // Git writes a repository path with forward slashes on EVERY platform, so a backslash that
    // survives decoding is a literal character of a file NAME rather than a separator. On Linux
    // `guidelines\node.md` is a page of its own and has nothing to do with `guidelines/node.md`, so
    // folding the one into the other would let this parser hand the gate a page that was never in
    // the patch: the classifier would apply another page's L3 rule to it and the receipt would be
    // minted for a page nobody wrote. Refusal is the only answer that keeps the identity honest.
    it.each([
      [
        'an unquoted backslash in the diff --git header',
        patch('diff --git a/guidelines\\node.md b/guidelines\\node.md', 'old mode 100644'),
      ],
      [
        'an unquoted backslash in the --- line',
        patch(
          'diff --git a/docs/x.md b/docs/x.md',
          '--- a/guidelines\\node.md',
          '+++ b/docs/x.md',
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ),
      ],
      [
        'an unquoted backslash in the +++ line',
        patch(
          'diff --git a/docs/x.md b/docs/x.md',
          '--- a/docs/x.md',
          '+++ b/guidelines\\node.md',
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ),
      ],
      [
        'a backslash escape in a quoted path',
        patch('diff --git "a/guidelines\\\\node.md" "b/guidelines\\\\node.md"', 'old mode 100644'),
      ],
      [
        'an octal escape that decodes to a backslash',
        patch(
          'diff --git "a/guidelines\\134node.md" "b/guidelines\\134node.md"',
          'old mode 100644',
        ),
      ],
      [
        'a backslash in a rename target, which the --- and +++ lines never name',
        patch(
          'diff --git a/docs/x.md b/docs/y.md',
          'similarity index 100%',
          'rename from docs/x.md',
          'rename to guidelines\\node.md',
        ),
      ],
      [
        // This fixture used to sit in the traversal list above and was expected to be refused for
        // escaping the repository, which it only was because the parser folded its backslashes into
        // slashes first. The refusal is now the earlier and stronger one, and it no longer depends
        // on the traversal check seeing a shape the patch never contained.
        'a traversal spelled with backslashes',
        patch(
          'diff --git "a/..\\\\..\\\\etc\\\\passwd" "b/..\\\\..\\\\etc\\\\passwd"',
          'old mode 100644',
        ),
      ],
    ])('refuses %s', (_name, input) => {
      expect(() => parseUnifiedDiff(input)).toThrow(MalformedPatchError)
      expect(() => parseUnifiedDiff(input)).toThrow(/backslash/i)
    })

    // A body line is content, so a file header smuggled into one must stay content. Without the hunk
    // header's line counts this fixture would parse as two files, one of them never classified.
    it('does not read a file header out of a hunk body', () => {
      const files = parseUnifiedDiff(
        patch(
          'diff --git a/docs/x.md b/docs/x.md',
          '--- a/docs/x.md',
          '+++ b/docs/x.md',
          '@@ -1 +1,3 @@',
          ' keep',
          '+diff --git a/evil.md b/evil.md',
          '+++ b/evil.md',
        ),
      )
      expect(files).toEqual([
        { path: 'docs/x.md', kind: 'modified', addedLines: 2, removedLines: 0 },
      ])
    })
  })
})

describe('removedLinesOf', () => {
  it('returns nothing for a patch that deletes nothing', () => {
    const text = patch(
      'diff --git a/one.md b/one.md',
      '--- a/one.md',
      '+++ b/one.md',
      '@@ -1,1 +1,2 @@',
      ' kept',
      '+added',
    )
    expect(removedLinesOf(text)).toEqual([])
  })

  it('returns the removed lines with their marker, in patch order', () => {
    const text = patch(
      'diff --git a/one.md b/one.md',
      '--- a/one.md',
      '+++ b/one.md',
      '@@ -1,4 +1,3 @@',
      ' context',
      '-a qualifier',
      '+plain text',
      '-a second qualifier',
    )
    expect(removedLinesOf(text)).toEqual(['-a qualifier', '-a second qualifier'])
  })

  it('keeps a removed thematic break, which is the whole reason for the pairing rule', () => {
    // A removed `---` arrives as `----`: one marker plus the three dashes of the original line. A
    // prefix filter on `---` would drop it, and a lost thematic break is the silent information
    // loss the removal diff exists to catch.
    const text = patch(
      'diff --git a/one.md b/one.md',
      '--- a/one.md',
      '+++ b/one.md',
      '@@ -1,3 +1,1 @@',
      ' kept',
      '----',
      '-A removed qualifier.',
    )
    expect(removedLinesOf(text)).toEqual(['----', '-A removed qualifier.'])
  })

  it('drops a --- file header only when a +++ header follows it', () => {
    expect(removedLinesOf('--- a/one.md\n+++ b/one.md\n-gone\n')).toEqual(['-gone'])
  })

  it('keeps a --- line that no +++ line follows, because then it is content', () => {
    expect(removedLinesOf('---\n-gone\n')).toEqual(['---', '-gone'])
  })

  it('keeps a removed line whose own text starts with a dash', () => {
    // The narrower filter (`'--- '`, with a space) still collides here, which is why the rule is
    // the pairing and not the prefix.
    expect(removedLinesOf('@@ -1,1 +1,0 @@\n--- a list item\n')).toEqual(['--- a list item'])
  })
})

// The character delta the doc-review agent is handed per file: characters the patch adds minus
// characters it removes, every line counted with the newline that ends it, exactly the unit a
// page's `content.length` is measured in.
describe('characterDeltasOf', () => {
  it('counts added minus removed characters per file, newlines included', () => {
    const deltas = characterDeltasOf(
      patch(
        'diff --git a/notes.md b/notes.md',
        '--- a/notes.md',
        '+++ b/notes.md',
        '@@ -1,3 +1,3 @@',
        ' context',
        '-gone',
        '+a longer line',
        ' tail',
      ),
    )
    // "a longer line\n" is 14, "gone\n" is 5.
    expect(deltas.get('notes.md')).toBe(9)
  })

  it('gives each file of a patch its own delta', () => {
    const deltas = characterDeltasOf(
      patch(
        'diff --git a/one.md b/one.md',
        '--- a/one.md',
        '+++ b/one.md',
        '@@ -1,1 +0,0 @@',
        '-removed',
        'diff --git a/two.md b/two.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/two.md',
        '@@ -0,0 +1,1 @@',
        '+added',
      ),
    )
    expect(deltas.get('one.md')).toBe(-8)
    expect(deltas.get('two.md')).toBe(6)
  })

  it('does not count a newline the file does not end with', () => {
    const deltas = characterDeltasOf(
      patch(
        'diff --git a/end.md b/end.md',
        '--- a/end.md',
        '+++ b/end.md',
        '@@ -1,1 +1,1 @@',
        '-old',
        '\\ No newline at end of file',
        '+new text',
        '\\ No newline at end of file',
      ),
    )
    // "new text" (8) replaces "old" (3), neither with a trailing newline.
    expect(deltas.get('end.md')).toBe(5)
  })
})
