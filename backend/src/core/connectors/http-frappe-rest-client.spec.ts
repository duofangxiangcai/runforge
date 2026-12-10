// Loaded per test (jest.resetModules): the site limiters live for the module, so every test starts
// with fresh ones, and the error classes come from the same load the client checks against.
let FrappeStatusError: typeof import('./frappe').FrappeStatusError
let isFrappeNotFound: typeof import('./frappe').isFrappeNotFound
let FrappeTimeoutError: typeof import('./frappe').FrappeTimeoutError
let frappeRateLimiter: typeof import('./frappe-rate-limit').frappeRateLimiter
let HttpFrappeRestClient: typeof import('./http-frappe-rest-client').HttpFrappeRestClient
let RateLimitWaitError: typeof import('./rate-limiter').RateLimitWaitError

beforeEach(async () => {
  jest.resetModules()
  ;({ FrappeStatusError, isFrappeNotFound, FrappeTimeoutError } = await import('./frappe'))
  ;({ frappeRateLimiter } = await import('./frappe-rate-limit'))
  ;({ HttpFrappeRestClient } = await import('./http-frappe-rest-client'))
  ;({ RateLimitWaitError } = await import('./rate-limiter'))
})

function fakeFetch(body: unknown, ok = true, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return {
      ok,
      status,
      statusText: ok ? 'OK' : 'ERR',
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response
  }) as unknown as typeof fetch
  return { fn, calls }
}

// A fetch that answers with raw bytes rather than JSON — what a private file download gets back.
function fakeBinaryFetch(bytes: Uint8Array, contentType = 'image/png', ok = true, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return {
      ok,
      status,
      statusText: ok ? 'OK' : 'ERR',
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
      },
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      json: async () => ({}),
    } as unknown as Response
  }) as unknown as typeof fetch
  return { fn, calls }
}

const AUTH = 'token KEY:SECRET'

// A fetch that never resolves on its own — only reacts to the AbortSignal firing, so a test can pin
// exactly which timeout budget aborted it.
function hangingFetch() {
  let aborted = false
  const fn = ((_url: string, init: RequestInit = {}) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('aborted', 'AbortError'))
      })
    })) as unknown as typeof fetch
  return { fn, wasAborted: () => aborted }
}

describe('HttpFrappeRestClient', () => {
  it('getDoc GETs /api/resource/{dt}/{name} with the token header and returns .data', async () => {
    const { fn, calls } = fakeFetch({ data: { name: 'ISS-1', subject: 'hi' } })
    const c = new HttpFrappeRestClient('https://erp.example.com/', AUTH, fn)
    const doc = await c.getDoc('Issue', 'ISS-1')
    expect(doc).toEqual({ name: 'ISS-1', subject: 'hi' })
    expect(calls[0].url).toBe('https://erp.example.com/api/resource/Issue/ISS-1')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(AUTH)
  })

  it('createDoc POSTs the doc body and returns .data', async () => {
    const { fn, calls } = fakeFetch({ data: { name: 'ISS-2', subject: 's' } })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    const doc = await c.createDoc('Issue', { subject: 's' })
    expect(doc).toEqual({ name: 'ISS-2', subject: 's' })
    expect(calls[0].url).toBe('https://erp.example.com/api/resource/Issue')
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ subject: 's' })
  })

  it('throws ERPNext {status} on a non-2xx, without leaking the token', async () => {
    const { fn } = fakeFetch({ exception: 'PermissionError' }, false, 403)
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await expect(c.getDoc('Issue', 'ISS-1')).rejects.toThrow(/ERPNext 403/)
    await expect(c.getDoc('Issue', 'ISS-1')).rejects.not.toThrow(/SECRET/)
  })

  // The status travels as data, so a caller can answer a missing document with a 404 instead of
  // parsing the message; the message keeps the form every log line reads.
  it('throws a FrappeStatusError carrying the status, which a 404 is recognised by', async () => {
    const { fn } = fakeFetch({ exception: 'DoesNotExistError' }, false, 404)
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    const err = await c.getDoc('HD Ticket', '77').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FrappeStatusError)
    expect((err as { status: number }).status).toBe(404)
    expect((err as Error).message).toBe('ERPNext 404: DoesNotExistError')
    expect(isFrappeNotFound(err)).toBe(true)
  })

  it('reads neither another status nor an outage as not found', async () => {
    const { fn } = fakeFetch({ exception: 'PermissionError' }, false, 403)
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    expect(isFrappeNotFound(await c.getDoc('HD Ticket', '77').catch((e: unknown) => e))).toBe(false)
    expect(isFrappeNotFound(new Error('ERPNext unreachable: timed out after 10000ms'))).toBe(false)
  })

  it('wraps a network-level failure (e.g. untrusted TLS) as "ERPNext unreachable"', async () => {
    const fn = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await expect(c.getDoc('Issue', 'ISS-1')).rejects.toThrow(/ERPNext unreachable/)
    // Refused before it was sent: not a timeout, so no caller reads it as "may have happened".
    await expect(c.getDoc('Issue', 'ISS-1')).rejects.not.toBeInstanceOf(FrappeTimeoutError)
  })

  it('uploadFile POSTs multipart to upload_file and reads the .message envelope', async () => {
    const { fn, calls } = fakeFetch({ message: { name: 'f1', file_name: 'shot.png' } })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    const doc = await c.uploadFile({
      doctype: 'HD Ticket',
      docname: 'HD-0001',
      fileName: 'shot.png',
      content: new Uint8Array([1, 2, 3]),
    })
    expect(doc).toEqual({ name: 'f1', file_name: 'shot.png' })
    expect(calls[0].url).toBe('https://erp.example.com/api/method/upload_file')
    expect(calls[0].init.method).toBe('POST')
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.Authorization).toBe(AUTH)
    // A multipart body carries its own boundary — sending the JSON content type breaks the parse.
    expect(headers['Content-Type']).toBeUndefined()
    const body = calls[0].init.body as FormData
    expect(body.get('doctype')).toBe('HD Ticket')
    expect(body.get('docname')).toBe('HD-0001')
  })

  // Frappe serves public files to anyone holding the URL, with no auth. Ticket attachments can carry
  // customer data, so the private flag is not a caller's choice — the client always sets it.
  it('uploadFile always marks the file private, with no way for a caller to opt out', async () => {
    const { fn, calls } = fakeFetch({ message: { name: 'f1' } })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await c.uploadFile({
      doctype: 'HD Ticket',
      docname: 'HD-0001',
      fileName: 'customer-data.png',
      content: new Uint8Array([1]),
    })
    expect((calls[0].init.body as FormData).get('is_private')).toBe('1')
  })

  it('downloadFile GETs the site-relative file_url with the token header and returns the bytes', async () => {
    const { fn, calls } = fakeBinaryFetch(new Uint8Array([137, 80, 78, 71]))
    const c = new HttpFrappeRestClient('https://erp.example.com/', AUTH, fn)

    const file = await c.downloadFile('/private/files/shot.png')

    expect(Array.from(file.content)).toEqual([137, 80, 78, 71])
    expect(file.contentType).toBe('image/png')
    expect(calls[0].url).toBe('https://erp.example.com/private/files/shot.png')
    expect(calls[0].init.method).toBe('GET')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(AUTH)
  })

  // `file_url` comes out of ERPNext data, so it is input, not a constant. Anything that could point the
  // request somewhere other than the configured site — an absolute URL, a protocol-relative `//host`,
  // a `..` escape — is refused before a request is made: this client holds the ERPNext credential, and
  // sending it to an attacker-chosen host would hand it over.
  it('downloadFile refuses a file_url that is not a plain site-relative path', async () => {
    const { fn, calls } = fakeBinaryFetch(new Uint8Array([1]))
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await expect(c.downloadFile('https://evil.example.com/steal')).rejects.toThrow(
      /unexpected file location/i,
    )
    await expect(c.downloadFile('//evil.example.com/steal')).rejects.toThrow(
      /unexpected file location/i,
    )
    await expect(c.downloadFile('/private/files/../../etc/passwd')).rejects.toThrow(
      /unexpected file location/i,
    )
    await expect(c.downloadFile('')).rejects.toThrow(/unexpected file location/i)
    expect(calls).toHaveLength(0)
  })

  it('downloadFile surfaces a non-2xx as an ERPNext error without leaking the token', async () => {
    const { fn } = fakeBinaryFetch(new Uint8Array([1]), 'text/html', false, 403)
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await expect(c.downloadFile('/private/files/shot.png')).rejects.toThrow(/ERPNext 403/)
    await expect(c.downloadFile('/private/files/shot.png')).rejects.not.toThrow(/SECRET/)
  })

  // The old guard was a regex that does not match what `fetch` actually does with the string: the
  // WHATWG URL parser treats a backslash as a slash for special schemes (host takeover), strips tabs
  // and newlines anywhere in the input (silently rewrites the path), and decodes `%2e%2e` into a real
  // `..` segment (climbs out of the intended directory) — each of these slipped past the regex. The
  // fix rejects the raw input that contains any of those constructs and separately resolves `fileUrl`
  // against the configured base, refusing anything that does not land on the same origin.
  it.each([
    ['/\\evil.example.com/x', 'backslash treated as a path separator, hijacking the host'],
    ['/\tevil.example.com/x', 'tab silently stripped by the URL parser'],
    ['/a/%2e%2e/b', 'percent-encoded dot-segment collapsed by the URL parser'],
    ['/\nevil.example.com/x', 'newline silently stripped by the URL parser'],
  ])(
    'downloadFile refuses %j (%s), which the URL parser would not resolve as written',
    async (value) => {
      const { fn, calls } = fakeBinaryFetch(new Uint8Array([1]))
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

      await expect(c.downloadFile(value)).rejects.toThrow(/unexpected file location/)
      expect(calls).toHaveLength(0)
    },
  )

  // An earlier version of this guard also refused these: it compared the resolved URL back to the raw
  // input byte-for-byte, and the URL parser percent-encodes an ordinary space or non-ASCII character on
  // the way out, so any filename containing either would fail that comparison even though it addresses
  // exactly the file it names. ERPNext permits both routinely, and `relay.service.ts`'s `readAttachment`
  // passes ERPNext's own `file_url` straight through — so a guard that refuses these breaks real
  // downloads, not just hostile ones.
  it.each([
    ['/files/ok.pdf', 'plain filename'],
    ['/private/files/a b.pdf', 'space in filename'],
    ['/files/Ümlaut.pdf', 'non-ASCII filename'],
    ['/files/a%20b.pdf', 'filename already percent-encoded'],
    ['/files/(1).pdf', 'parentheses in filename'],
    ['/files/a+b.pdf', 'plus sign in filename'],
    ['/files/a&b.pdf', 'ampersand in filename'],
  ])('downloadFile accepts %j (%s), an ordinary ERPNext attachment', async (value) => {
    const { fn, calls } = fakeBinaryFetch(new Uint8Array([137, 80, 78, 71]))
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await expect(c.downloadFile(value)).resolves.toBeDefined()
    expect(calls[0].url).toBe(`https://erp.example.com${value}`)
  })

  it('downloadFile still accepts an ordinary Frappe file path', async () => {
    const { fn, calls } = fakeBinaryFetch(new Uint8Array([137, 80, 78, 71]))
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await expect(c.downloadFile('/files/invoice.pdf')).resolves.toBeDefined()
    expect(calls[0].url).toBe('https://erp.example.com/files/invoice.pdf')
  })

  it('whoAmI GETs the get_logged_user whitelisted method and reads .message', async () => {
    const { fn, calls } = fakeFetch({ message: 'cndeveloper@corp.example.com' })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    const email = await c.whoAmI()
    expect(email).toBe('cndeveloper@corp.example.com')
    expect(calls[0].url).toBe('https://erp.example.com/api/method/frappe.auth.get_logged_user')
    expect(calls[0].init.method).toBe('GET')
  })

  it('hasPermission unwraps { has_permission } from .message into a boolean', async () => {
    for (const [message, want] of [
      [{ has_permission: true }, true],
      [{ has_permission: false }, false],
      [true, true],
      [null, false],
    ] as const) {
      const { fn, calls } = fakeFetch({ message })
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
      expect(await c.hasPermission('HD Ticket', 'T 1', 'write')).toBe(want)
      expect(calls[0].url).toContain('frappe.client.has_permission?')
      expect(calls[0].url).toContain('perm_type=write')
    }
  })

  // The Link-field autocomplete Frappe's own Desk uses. It `return`s its list rather than writing
  // frappe.response, so Frappe's REST layer wraps it in the `message` envelope — the same one
  // upload_file and get_logged_user already use. Verified against frappe version-15 and develop.
  it('searchLink POSTs the search_link whitelisted method and reads .message', async () => {
    const { fn, calls } = fakeFetch({
      message: [{ value: 'wang@cn.example.com', description: 'Wang Wei' }],
    })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    const hits = await c.searchLink({
      doctype: 'HD Agent',
      txt: 'wang',
      filters: { is_active: true },
      pageLength: 10,
    })

    expect(hits).toEqual([{ value: 'wang@cn.example.com', description: 'Wang Wei' }])
    expect(calls[0].url).toBe('https://erp.example.com/api/method/frappe.desk.search.search_link')
    expect(calls[0].init.method).toBe('POST')
    // Nested filters ride in a JSON body rather than a query string: search_link declares
    // `filters: str | dict | list`, and a POST body arrives as a real dict with no encoding dance.
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      doctype: 'HD Agent',
      txt: 'wang',
      filters: { is_active: true },
      page_length: 10,
    })
  })

  // Frappe's standard assignment. Writing the `_assign` field directly would leave the field set but
  // create no ToDo, so the assignee is never actually told — this method is the only correct route.
  it('assignTo POSTs assign_to.add with the users as a JSON string', async () => {
    const { fn, calls } = fakeFetch({ message: [{ name: 'TODO-1', owner: 'wang@cn.example.com' }] })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await c.assignTo({
      doctype: 'HD Ticket',
      docname: 'HD-7',
      users: ['wang@cn.example.com', 'becker@de.example.com'],
    })

    expect(calls[0].url).toBe('https://erp.example.com/api/method/frappe.desk.form.assign_to.add')
    expect(calls[0].init.method).toBe('POST')
    // Flat, not nested under `args`: assign_to.add's `_add` falls back to frappe.local.form_dict when
    // called with no args, so the fields land straight from the request body. `assign_to` goes through
    // frappe.parse_json, which is why the list is sent as a JSON string — the form Frappe's own Desk
    // sends, and unambiguous for every parse_json version.
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      doctype: 'HD Ticket',
      name: 'HD-7',
      assign_to: JSON.stringify(['wang@cn.example.com', 'becker@de.example.com']),
    })
  })

  // The counterpart to assignTo, and deliberately NOT symmetric with it: `assign_to.remove` takes a
  // single user as a plain string, where `add` takes a JSON-encoded list. Sending an array here (or a
  // JSON string of one) removes nobody — Frappe looks up one ToDo by exact owner.
  it('unassignFrom POSTs assign_to.remove with the user as a plain string', async () => {
    const { fn, calls } = fakeFetch({ message: {} })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    await c.unassignFrom({ doctype: 'HD Ticket', docname: 'HD-7', user: 'wang@cn.example.com' })

    expect(calls[0].url).toBe(
      'https://erp.example.com/api/method/frappe.desk.form.assign_to.remove',
    )
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      doctype: 'HD Ticket',
      name: 'HD-7',
      assign_to: 'wang@cn.example.com',
    })
  })

  // Helpdesk's own aggregate for a ticket's activity feed. Like every whitelisted method it answers in
  // the `message` envelope, and like assign_to.* it reads its argument off form_dict — so the ticket
  // rides flat in the body rather than nested under `args`.
  it('getTicketActivities POSTs the helpdesk aggregate and reads .message', async () => {
    const { fn, calls } = fakeFetch({
      message: {
        comments: [{ name: 'c1', commented_by: 'Administrator', content: '<p>hi</p>' }],
        history: [{ name: 'h1', action: 'set status to Open', owner: 'wang@cn.example.com' }],
        communications: [],
        views: [],
        calls: [],
      },
    })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    const activities = await c.getTicketActivities('19')

    expect(activities.comments).toEqual([
      { name: 'c1', commented_by: 'Administrator', content: '<p>hi</p>' },
    ])
    expect(activities.history).toEqual([
      { name: 'h1', action: 'set status to Open', owner: 'wang@cn.example.com' },
    ])
    expect(calls[0].url).toBe(
      'https://erp.example.com/api/method/helpdesk.helpdesk.doctype.hd_ticket.api.get_ticket_activities',
    )
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ ticket: '19' })
  })

  // The aggregate carries three more collections we deliberately do not model (communications, views,
  // calls). A response that omits the two we do read must still answer with something iterable rather
  // than undefined, or every caller downstream needs its own guard.
  it('getTicketActivities defaults the two collections it reads to empty', async () => {
    const { fn } = fakeFetch({ message: {} })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)

    const activities = await c.getTicketActivities('19')

    expect(activities.comments).toEqual([])
    expect(activities.history).toEqual([])
  })

  // REQ-0032 C3: listDocs is unpaged, and by default a `fields=["*"]` full-table scan (unlike the
  // single-doc getDoc/createDoc/updateDoc calls), so a timeout on it is a sizing cliff — above a few
  // thousand rows the read simply never completes, and REQ-0032's sweep abandons its whole pass when
  // that happens. The larger timeout moves the cliff out; narrowing `fields` (below) is what removes
  // it.
  it('requests only the named columns when listDocs is given fields', async () => {
    const { fn, calls } = fakeFetch({ data: [] })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await c.listDocs('HD Ticket', undefined, ['name', 'status', 'ticket_type', 'modified'])
    expect(calls[0].url).toContain(
      `fields=${encodeURIComponent('["name","status","ticket_type","modified"]')}`,
    )
    expect(calls[0].url).not.toContain(encodeURIComponent('["*"]'))
  })

  it('adds paging, ordering and operator filters only when asked', async () => {
    const { fn, calls } = fakeFetch({ data: [] })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await c.listDocs('HD Ticket', { status: 'Open' }, ['name'], {
      limit: 20,
      start: 40,
      orderBy: 'modified desc',
      extraFilters: [['modified', '>=', '2026-10-10 10:00:00']],
    })
    const url = calls[0].url
    expect(url).toContain('limit_page_length=20')
    expect(url).toContain('limit_start=40')
    expect(url).toContain(`order_by=${encodeURIComponent('modified desc')}`)
    const filters = JSON.parse(decodeURIComponent(url.split('filters=')[1]))
    expect(filters).toEqual([
      ['HD Ticket', 'status', '=', 'Open'],
      ['HD Ticket', 'modified', '>=', '2026-10-10 10:00:00'],
    ])
    await c.listDocs('HD Ticket')
    expect(calls[1].url).toContain('limit_page_length=0')
    expect(calls[1].url).not.toMatch(/limit_start|order_by|filters/)
  })

  // Every pre-existing caller omits `fields` and must keep getting every column.
  it('still requests ["*"] when listDocs is given no fields', async () => {
    const { fn, calls } = fakeFetch({ data: [] })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await c.listDocs('HD Ticket')
    expect(calls[0].url).toContain(`fields=${encodeURIComponent('["*"]')}`)
  })

  it('falls back to ["*"] when listDocs is given an empty fields array', async () => {
    const { fn, calls } = fakeFetch({ data: [] })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
    await c.listDocs('HD Ticket', undefined, [])
    expect(calls[0].url).toContain(`fields=${encodeURIComponent('["*"]')}`)
  })

  it('gives createDoc a 30s timeout, so a slow create is not reported as failed', async () => {
    jest.useFakeTimers()
    try {
      const { fn, wasAborted } = hangingFetch()
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
      const pending = c.createDoc('HD Ticket', { subject: 's' })
      pending.catch(() => {})

      await jest.advanceTimersByTimeAsync(10_001)
      expect(wasAborted()).toBe(false)

      await jest.advanceTimersByTimeAsync(20_000)
      expect(wasAborted()).toBe(true)
      await expect(pending).rejects.toThrow(/timed out after 30000ms/)
    } finally {
      jest.useRealTimers()
    }
  })

  it('gives listDocs a 30s timeout, longer than the 10s single-doc default', async () => {
    jest.useFakeTimers()
    try {
      const { fn, wasAborted } = hangingFetch()
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
      const pending = c.listDocs('HD Ticket')
      pending.catch(() => {})

      await jest.advanceTimersByTimeAsync(10_000)
      expect(wasAborted()).toBe(false)

      await jest.advanceTimersByTimeAsync(20_001)
      expect(wasAborted()).toBe(true)
      await expect(pending).rejects.toThrow(/timed out after 30000ms/)
    } finally {
      jest.useRealTimers()
    }
  })

  it("leaves getDoc at the base 10s timeout, unaffected by listDocs' larger budget", async () => {
    jest.useFakeTimers()
    try {
      const { fn, wasAborted } = hangingFetch()
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn)
      const pending = c.getDoc('Issue', 'ISS-1')
      pending.catch(() => {})

      await jest.advanceTimersByTimeAsync(10_001)
      expect(wasAborted()).toBe(true)
      await expect(pending).rejects.toThrow(/timed out after 10000ms/)
      // Its own class: a write that timed out may have been carried out (relay create, finding #1).
      await expect(pending).rejects.toBeInstanceOf(FrappeTimeoutError)
    } finally {
      jest.useRealTimers()
    }
  })
})

// Frappe Cloud throttles a site past 60 requests a minute, so every call waits for a slot first.
describe('HttpFrappeRestClient rate limit', () => {
  function countingLimiter() {
    let acquired = 0
    return { acquire: () => (acquired++, Promise.resolve()), acquired: () => acquired }
  }

  it('sends nothing until the limiter grants a slot', async () => {
    let grant: () => void = () => undefined
    const limiter = { acquire: () => new Promise<void>((resolve) => (grant = resolve)) }
    const { fn, calls } = fakeFetch({ data: { name: 'ISS-1' } })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { limiter })
    const pending = c.getDoc('Issue', 'ISS-1')
    await Promise.resolve()
    expect(calls).toHaveLength(0)
    grant()
    await expect(pending).resolves.toEqual({ name: 'ISS-1' })
    expect(calls).toHaveLength(1)
  })

  // Waiting for a slot is not the request being slow: the timeout belongs to the request itself.
  it('starts the timeout once the slot is granted, not while waiting for it', async () => {
    jest.useFakeTimers()
    try {
      const limiter = { acquire: () => new Promise<void>((r) => setTimeout(r, 15_000)) }
      const { fn, wasAborted } = hangingFetch()
      const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { limiter })
      const pending = c.getDoc('Issue', 'ISS-1')
      pending.catch(() => {})

      await jest.advanceTimersByTimeAsync(15_000 + 9_999)
      expect(wasAborted()).toBe(false)
      await jest.advanceTimersByTimeAsync(2)
      expect(wasAborted()).toBe(true)
      await expect(pending).rejects.toThrow(/timed out after 10000ms/)
    } finally {
      jest.useRealTimers()
    }
  })

  it('takes one slot per request, file downloads and method calls included', async () => {
    const limiter = countingLimiter()
    const { fn } = fakeFetch({ data: [], message: 'me@example.com' })
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { limiter })
    await c.getDoc('Issue', 'ISS-1')
    await c.listDocs('Issue')
    await c.whoAmI()
    expect(limiter.acquired()).toBe(3)

    const bytes = fakeBinaryFetch(new Uint8Array([1]))
    const d = new HttpFrappeRestClient('https://erp.example.com', AUTH, bytes.fn, { limiter })
    await d.downloadFile('/private/files/a.png')
    expect(limiter.acquired()).toBe(4)
  })

  // A refused file location never reaches ERPNext, so it costs no slot.
  it('takes no slot for a request it refuses before sending', async () => {
    const limiter = countingLimiter()
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fakeFetch({}).fn, {
      limiter,
    })
    await expect(c.downloadFile('https://evil.example/x')).rejects.toThrow()
    expect(limiter.acquired()).toBe(0)
  })

  // Every client of a site waits on that site's one limiter, whoever built it. Observed through a
  // pause of the shared limiter, which only a client that uses it would honour.
  it('waits on the shared limiter of its site unless given one', async () => {
    jest.useFakeTimers()
    try {
      const { fn, calls } = fakeFetch({ data: { name: 'ISS-1' } })
      frappeRateLimiter('https://erp.example.com').pause(5_000)
      const c = new HttpFrappeRestClient('https://erp.example.com/', AUTH, fn)
      const pending = c.getDoc('Issue', 'ISS-1')
      await jest.advanceTimersByTimeAsync(4_999)
      expect(calls).toHaveLength(0)
      await jest.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toEqual({ name: 'ISS-1' })
    } finally {
      jest.useRealTimers()
    }
  })

  // Read as a client fault, like any other 4xx: no retry and no tripped circuit for everybody else.
  it('reports a request that found no slot in time as a 429, without sending it', async () => {
    const limiter = { acquire: () => Promise.reject(new RateLimitWaitError(30_000)) }
    const { fn, calls } = fakeFetch({})
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { limiter })
    const refusal = await c.getDoc('Issue', 'ISS-1').catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(FrappeStatusError)
    expect((refusal as { status: number }).status).toBe(429)
    expect(calls).toHaveLength(0)
  })

  it("on Frappe's own 429 holds the site and sends once more", async () => {
    const paused: number[] = []
    const limiter = { acquire: async () => undefined, pause: (ms: number) => void paused.push(ms) }
    const answers = [
      new Response(JSON.stringify({}), { status: 429, headers: { 'retry-after': '3' } }),
      new Response(JSON.stringify({ data: { name: 'ISS-1' } }), { status: 200 }),
    ]
    const fn = (async () => answers.shift()!) as unknown as typeof fetch
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { limiter })
    await expect(c.getDoc('Issue', 'ISS-1')).resolves.toEqual({ name: 'ISS-1' })
    expect(paused).toEqual([3_000])
  })
})

describe('HttpFrappeRestClient identity', () => {
  it('remembers who its credential is, and asks again after a failed answer', async () => {
    let calls = 0
    let fail = true
    const fn = (async () => {
      calls++
      if (fail) throw new Error('down')
      return { ok: true, status: 200, json: async () => ({ message: 'me@example.com' }) }
    }) as unknown as typeof fetch
    const c = new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, {
      limiter: { acquire: async () => undefined },
    })
    await expect(c.whoAmI()).rejects.toThrow(/unreachable/)
    fail = false
    expect(await c.whoAmI()).toBe('me@example.com')
    expect(await c.whoAmI()).toBe('me@example.com')
    expect(calls).toBe(2)
  })

  it('is a personal credential unless built as the shared one', () => {
    const fn = fakeFetch({}).fn
    expect(new HttpFrappeRestClient('https://erp.example.com', AUTH, fn).sharedCredential).toBe(
      false,
    )
    expect(
      new HttpFrappeRestClient('https://erp.example.com', AUTH, fn, { shared: true })
        .sharedCredential,
    ).toBe(true)
  })
})
