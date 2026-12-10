import { buildRedactor, REDACTED } from './redaction'

describe('buildRedactor', () => {
  const redact = buildRedactor(['glpat-abc123XYZ', 'hunter2'])

  it('replaces a configured secret value wherever it appears', () => {
    expect(redact('cloning with glpat-abc123XYZ ok')).toBe(`cloning with ${REDACTED} ok`)
    expect(redact('pw=hunter2;pw=hunter2')).toBe(`pw=${REDACTED};pw=${REDACTED}`)
  })

  it('redacts a bearer token it was never told about', () => {
    expect(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    )
  })

  it('redacts a private key block', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKC\n-----END RSA PRIVATE KEY-----'
    expect(redact(`key:\n${key}\ndone`)).toBe(`key:\n${REDACTED}\ndone`)
  })

  it('redacts common credential prefixes', () => {
    expect(redact('token glpat-ZZZZZZZZZZZZZZZZZZZZ here')).toBe(`token ${REDACTED} here`)
    expect(redact('AKIAIOSFODNN7EXAMPLE')).toBe(REDACTED)
    expect(redact('sk-ant-api03-0123456789abcdefghij')).toBe(REDACTED)
  })

  it('redacts a model gateway token (aiw1.<base64url>.<hex hmac>) it was never told about', () => {
    const token = `aiw1.eyJrIjoiYXR0ZW1wdCIsImEiOjd9_-Ab.${'0a'.repeat(32)}`
    expect(redact(`detail: sent ${token} upstream`)).toBe(`detail: sent ${REDACTED} upstream`)
    expect(redact(`{"model":"${token}"}`)).toBe(`{"model":"${REDACTED}"}`)
  })

  it('leaves ordinary output alone', () => {
    expect(redact('3 tests passed in 1.2s')).toBe('3 tests passed in 1.2s')
  })

  it('ignores blank entries in the configured secret list', () => {
    const r = buildRedactor(['', '   '])
    expect(r('nothing to hide')).toBe('nothing to hide')
  })

  it('treats a secret containing a dot literally, not as a regex wildcard', () => {
    const r = buildRedactor(['a.c'])
    expect(r('has a.c inside')).toBe(`has ${REDACTED} inside`)
    // if '.' were a wildcard, this unrelated string would also match and leak the defect
    expect(r('has aXc inside')).toBe('has aXc inside')
  })

  it('treats a secret containing parentheses literally, not as a regex group', () => {
    const r = buildRedactor(['token(prod)'])
    expect(r('key=token(prod) end')).toBe(`key=${REDACTED} end`)
  })

  it('redacts the longer secret first so a shorter secret that is its prefix does not fragment it', () => {
    const r = buildRedactor(['abc', 'abcdef'])
    expect(r('value abcdef here')).toBe(`value ${REDACTED} here`)
  })

  // The placeholder is text like any other, and a second pass over it used to find a short secret
  // INSIDE it: `[REDACTED]` contains `ACT`, `RED` and `ED`, so a configured secret spelled that way
  // rewrote an earlier replacement into `[RE[REDACTED]ED]`. The corrupted output is what lands in
  // the journal and the audit timeline, so the record of the run is the thing destroyed.
  it('never rewrites a placeholder it has already written', () => {
    const r = buildRedactor(['a-real-long-secret-value', 'ACT'])
    expect(r('key=a-real-long-secret-value')).toBe(`key=${REDACTED}`)
  })

  it("does not let one configured secret fragment another secret's placeholder", () => {
    const r = buildRedactor(['hunter2hunter2hunter2', 'ED'])
    expect(r('pw=hunter2hunter2hunter2')).toBe(`pw=${REDACTED}`)
  })

  // Every configured secret still goes, whatever its length: a short one is a misconfiguration and a
  // redactor that silently skipped it would leak exactly what it was told to remove.
  it('still redacts a configured secret that is only a few characters long', () => {
    const r = buildRedactor(['xy'])
    expect(r('value xy here')).toBe(`value ${REDACTED} here`)
  })
})

// The patterns are the ONLY redaction the audit timeline gets: `core/audit/audit-detail.ts` calls
// `buildRedactor([])`, with no literal secrets, because `govern` has no secret inventory injected.
// So these cases are about shapes reaching a durable, user-visible log.
describe('buildRedactor pattern coverage', () => {
  const redact = buildRedactor([])

  it('redacts a private key block whose header is not upper-case', () => {
    const key = '-----BEGIN private key-----\nMIIEpAIBAAKC\n-----END private key-----'
    expect(redact(`key:\n${key}\ndone`)).toBe(`key:\n${REDACTED}\ndone`)
  })

  it('redacts a lower-case bearer token', () => {
    expect(redact('authorization: bearer eyJhbGciOiJIUzI1NiJ9.abc.def')).toBe(
      `authorization: bearer ${REDACTED}`,
    )
  })

  it('redacts a bearer token whose first characters are base64 padding and symbols', () => {
    expect(redact('Bearer YWJj+ZGVm/Z2hp=aBcDeFgH')).toBe(`Bearer ${REDACTED}`)
  })

  it('redacts the value of token= but keeps the key name readable', () => {
    expect(redact('curl -H "x: token=eyJhbGciOiJIUzI1NiJ9abc"')).toBe(
      `curl -H "x: token=${REDACTED}"`,
    )
  })

  it('redacts api_key=, api-key= and apikey= values', () => {
    expect(redact('api_key=0123456789abcdefghij done')).toBe(`api_key=${REDACTED} done`)
    expect(redact('api-key=0123456789abcdefghij done')).toBe(`api-key=${REDACTED} done`)
    expect(redact('apikey=0123456789abcdefghij done')).toBe(`apikey=${REDACTED} done`)
  })

  it('redacts an access_token value carrying base64 characters', () => {
    expect(redact('access_token=ya29.a0AfH6+SMB/xyz=abcdefgh end')).toBe(
      `access_token=${REDACTED} end`,
    )
  })

  it('redacts a secret: value', () => {
    expect(redact('secret: 0123456789abcdefghij')).toBe(`secret: ${REDACTED}`)
  })

  // `refresh_token` / `csrf_token` / `id_token` / `secret_key` are the same `key=value` form the
  // finding names, and a refresh token outlives the access token the rule already covered. They were
  // missed because `_` is a word character, so `\b` never sat between `refresh` and `token`.
  it('redacts the underscore-prefixed token keys, not only access_token', () => {
    expect(redact('refresh_token=ya29AbCdEfGhIjKlMnOp')).toBe(`refresh_token=${REDACTED}`)
    expect(redact('csrf_token=0123456789abcdefghij')).toBe(`csrf_token=${REDACTED}`)
    expect(redact('id_token=0123456789abcdefghij')).toBe(`id_token=${REDACTED}`)
    expect(redact('X-Auth-Token: 0123456789abcdefghij')).toBe(`X-Auth-Token: ${REDACTED}`)
  })

  it('redacts secret_key, secret-key and secretkey values', () => {
    expect(redact('secret_key=0123456789abcdefghij')).toBe(`secret_key=${REDACTED}`)
    expect(redact('secret-key=0123456789abcdefghij')).toBe(`secret-key=${REDACTED}`)
    expect(redact('secretkey=0123456789abcdefghij')).toBe(`secretkey=${REDACTED}`)
  })

  // `password=` is the most common credential key in captured command output, and it was the one
  // form the rest of this machinery could not reach.
  it('redacts password and passwd values', () => {
    expect(redact('password=0123456789abcdefghij')).toBe(`password=${REDACTED}`)
    expect(redact('passwd=0123456789abcdefghij')).toBe(`passwd=${REDACTED}`)
    expect(redact('db_password=0123456789abcdefghij')).toBe(`db_password=${REDACTED}`)
    expect(redact('PASSWORD=0123456789abcdefghij')).toBe(`PASSWORD=${REDACTED}`)
    expect(redact('{"password": "0123456789abcdefghij"}')).toBe(`{"password": "${REDACTED}"}`)
  })

  it('redacts the quoted JSON forms without eating the key or the quotes', () => {
    expect(redact('{"access_token": "0123456789abcdefghij"}')).toBe(
      `{"access_token": "${REDACTED}"}`,
    )
    expect(redact("{'api_key':'0123456789abcdefghij'}")).toBe(`{'api_key':'${REDACTED}'}`)
  })
})

// Over-redaction is a real cost on the audit timeline, not a theoretical one: a reader who gets
// `[REDACTED]` where a path or a commit id used to be has lost the only copy. `=`, `/` and a `{16,}`
// run match plenty of things that are not secrets, so these assert what must SURVIVE.
describe('buildRedactor leaves ordinary output intact', () => {
  const redact = buildRedactor([])

  // Each of these CONTAINS a key the rule recognises, so it actually reaches the rule and a
  // sloppier version of it would redact them. A survivor test built from text the pattern can never
  // match passes against any implementation, including a broken one, and guards nothing.

  it('keeps a URL path segment named like a key, because `/` is not a key/value separator', () => {
    // Admit `/` into the separator class and this 40-char commit SHA disappears from the timeline.
    const url = 'https://gitlab.example.com/api/v4/token/8509fe7dcafe4c1b2d3e4f5a6b7c8d9e0f1a2b3c'
    expect(redact(`GET ${url}`)).toBe(`GET ${url}`)
  })

  // Each line survives unchanged.
  it.each([
    // Drop the non-alphanumeric guard in front of the key list and this 40-char SHA disappears.
    [
      'a long unbroken value whose key is only the tail of a longer word',
      'mysecret: 8509fe7dcafe4c1b2d3e4f5a6b7c8d9e0f1a2b3c',
    ],
    ['a key/value whose value is shorter than the sixteen-character bound', 'token=abc12 retry'],
    // Same guard as the `mysecret:` case, asserted for the key most likely to appear in prose.
    [
      'a long unbroken value whose key is `password` only as a word tail',
      'mypassword: 8509fe7dcafe4c1b2d3e4f5a6b7c8d9e0f1a2b3c',
    ],
    [
      'a sentence that merely mentions the word secret',
      'The secret: do not tell anyone about the release date.',
    ],
    [
      'a bearer-adjacent word that is not an Authorization header',
      'the standard bearer walked ahead of the column',
    ],
  ])('keeps %s', (_case, line) => {
    expect(redact(line)).toBe(line)
  })
})

// A gap, not a cost: this one leaks. It is pinned so it is visible in the suite rather than only in
// a report, and so closing it later is a deliberate test edit instead of a silent behaviour change.
describe('buildRedactor gaps that are known and NOT yet closed', () => {
  const redact = buildRedactor([])

  it('does NOT redact a credential shorter than the sixteen-character bound', () => {
    // Most human-chosen passwords are shorter than this, so `password=` coverage is real but
    // partial. Lowering the bound for one key is not free: it is the same bound that keeps ordinary
    // prose and short identifiers intact everywhere else in these rules.
    const line = 'password=hunter2'
    expect(redact(line)).toBe(line)
  })
})

// These are NOT bugs and NOT accidents: erring toward redaction in a security log is the chosen
// direction, and keeping the key name carries most of the diagnosability back. They are pinned here
// so the cost is visible in the suite rather than asserted in a comment, and so a future change that
// narrows the rule has to edit a test on purpose instead of drifting silently.
describe('buildRedactor over-redaction that is a known, accepted cost', () => {
  const redact = buildRedactor([])

  it('redacts an ordinary filesystem path introduced through a key', () => {
    expect(redact('secret: /var/run/secrets/kubernetes.io/serviceaccount')).toBe(
      `secret: ${REDACTED}`,
    )
  })

  it('redacts the right-hand side of source and diff lines that assign a key', () => {
    // This redactor also runs over harness runner output and attempt logs, where ordinary source
    // shows up verbatim — so this one costs real readability, not a hypothetical.
    expect(redact('const apiKey = process.env.CONNECTOR_API_KEY')).toBe(
      `const apiKey = ${REDACTED}`,
    )
  })
})
