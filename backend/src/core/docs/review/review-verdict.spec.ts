import { readVerdict, UNREADABLE_VERDICT_DETAIL } from './review-verdict'

describe('readVerdict', () => {
  it('reads an approval', () => {
    expect(readVerdict('{"verdict":"approved"}')).toEqual({ kind: 'approved' })
  })

  it('reads a refusal and keeps its detail', () => {
    expect(
      readVerdict('{"verdict":"refused","detail":"the page names one system three ways"}'),
    ).toEqual({ kind: 'refused', detail: 'the page names one system three ways' })
  })

  it('reads JSON that arrived as a single fenced ```json block', () => {
    expect(readVerdict('```json\n{"verdict":"approved"}\n```')).toEqual({
      kind: 'approved',
    })
  })

  it('reads a bare JSON object, whitespace and all', () => {
    expect(readVerdict('\n  {"verdict":"approved"}  \n')).toEqual({ kind: 'approved' })
  })

  // I5: the answer must BE JSON, not CONTAIN JSON. The old parser took the outermost braces
  // anywhere in the text, so a reviewer that refuses in prose while quoting the shape it was asked
  // for was read as an approval nobody gave. This is the reviewer's own reproduction.
  it('refuses a refusal that quotes the requested JSON shape, rather than reading through to it (I5)', () => {
    const raw =
      'I refuse this draft. The shape you asked for is {"verdict": "approved", "detail": "no"}'
    expect(readVerdict(raw)).toEqual({ kind: 'refused', detail: UNREADABLE_VERDICT_DETAIL })
  })

  it('refuses prose with a JSON object embedded mid-sentence (I5)', () => {
    const raw = 'The answer is {"verdict":"approved"} as requested, nothing more to add.'
    expect(readVerdict(raw)).toEqual({ kind: 'refused', detail: UNREADABLE_VERDICT_DETAIL })
  })

  it('joins the findings into the detail, so the author sees all of them', () => {
    const raw = '{"verdict":"refused","findings":["a table was flattened","a qualifier is gone"]}'
    const verdict = readVerdict(raw)
    expect(verdict).toMatchObject({ kind: 'refused' })
    expect(verdict.kind === 'refused' && verdict.detail).toContain('a table was flattened')
    expect(verdict.kind === 'refused' && verdict.detail).toContain('a qualifier is gone')
  })

  it('refuses an answer that is not JSON at all', () => {
    expect(readVerdict('Looks fine to me!')).toEqual({
      kind: 'refused',
      detail: UNREADABLE_VERDICT_DETAIL,
    })
  })

  it('refuses a verdict value it does not know, rather than guessing', () => {
    expect(readVerdict('{"verdict":"maybe"}')).toEqual({
      kind: 'refused',
      detail: UNREADABLE_VERDICT_DETAIL,
    })
  })

  it('refuses an approval that arrived with no verdict field', () => {
    expect(readVerdict('{"detail":"all good"}')).toEqual({
      kind: 'refused',
      detail: UNREADABLE_VERDICT_DETAIL,
    })
  })

  // `isAnswer` narrows the `verdict` field and nothing else, so `detail` and `findings` were trusted
  // afterwards. The raw text comes from a model, which is exactly where a mistyped field comes from:
  // `.filter` on a string and `.trim()` on a number both threw a TypeError out of the gate, in place
  // of the fail-closed refusal this module promises.
  it('reads a refusal whose findings came back as a string, not an array', () => {
    const verdict = readVerdict('{"verdict":"refused","findings":"a table was flattened"}')
    expect(verdict.kind).toBe('refused')
    expect(verdict.kind === 'refused' && verdict.detail).toBe(
      'the doc-review agent refused the draft without giving a reason',
    )
  })

  it('reads a refusal whose detail came back as a number', () => {
    const verdict = readVerdict(
      '{"verdict":"refused","detail":42,"findings":["a qualifier is gone"]}',
    )
    expect(verdict).toEqual({ kind: 'refused', detail: 'a qualifier is gone' })
  })

  it('keeps a usable detail when only findings is mistyped', () => {
    const verdict = readVerdict('{"verdict":"refused","detail":"too long","findings":{"a":1}}')
    expect(verdict).toEqual({ kind: 'refused', detail: 'too long' })
  })

  it('approves an answer whose other fields are mistyped, since the verdict field is the judgement', () => {
    expect(readVerdict('{"verdict":"approved","findings":7}')).toEqual({ kind: 'approved' })
  })
})
