import { cutDiffParts, fileDiffParts } from './file-diffs'

const FORMAT = {
  header: (f: { oldPath: string; newPath: string }) => `## ${f.oldPath} -> ${f.newPath}\n`,
  emptyNote: (f: { tooLarge?: boolean }) => (f.tooLarge ? '(too large)\n' : null),
}

describe('fileDiffParts', () => {
  it('renders each file under its header and ends every body with a newline', () => {
    expect(
      fileDiffParts(
        [
          { oldPath: 'a', newPath: 'a', diff: '+x' },
          { oldPath: 'b', newPath: 'c', diff: '-y\n' },
        ],
        FORMAT,
      ),
    ).toEqual(['## a -> a\n+x\n', '## b -> c\n-y\n'])
  })

  it('puts the note in place of a body the forge left out, and keeps an empty body otherwise', () => {
    expect(
      fileDiffParts(
        [
          { oldPath: 'big', newPath: 'big', diff: '', tooLarge: true },
          { oldPath: 'mode', newPath: 'mode', diff: '' },
        ],
        FORMAT,
      ),
    ).toEqual(['## big -> big\n(too large)\n', '## mode -> mode\n\n'])
  })
})

describe('cutDiffParts', () => {
  it('answers the whole text when it fits', () => {
    expect(cutDiffParts(['ab', 'cd'], 10)).toEqual({
      text: 'abcd',
      whole: 4,
      cut: false,
      shownWhole: 2,
    })
  })

  it('cuts at the budget and counts the files that fit whole', () => {
    expect(cutDiffParts(['abc', 'def', 'ghi'], 5)).toEqual({
      text: 'abcde',
      whole: 9,
      cut: true,
      shownWhole: 1,
    })
  })
})
