import {
  frappeFetch,
  frappeRateLimiter,
  frappeRequestsPerMinute,
  throughLimiter,
} from './frappe-rate-limit'

// A limiter that records what it is asked for and grants at once.
function recordingLimiter() {
  const events: string[] = []
  return {
    acquire: () => (events.push('acquire'), Promise.resolve()),
    pause: (ms: number) => void events.push(`pause ${ms}`),
    events,
  }
}

const answer = (status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({}), { status, headers })

describe('frappeRequestsPerMinute', () => {
  it('is 60 unless ERPNEXT_MAX_REQUESTS_PER_MINUTE says otherwise', () => {
    expect(frappeRequestsPerMinute({})).toBe(60)
    expect(frappeRequestsPerMinute({ ERPNEXT_MAX_REQUESTS_PER_MINUTE: '55' })).toBe(55)
  })

  // A typo must not lift the limit or stop all traffic.
  it('keeps 60 for a value nobody could have meant', () => {
    for (const raw of ['0', '-5', '1.5', 'sixty', '']) {
      expect(frappeRequestsPerMinute({ ERPNEXT_MAX_REQUESTS_PER_MINUTE: raw })).toBe(60)
    }
  })
})

// The limit is Frappe's per site, so every client of one ERPNext shares it: every user's credential,
// the global key, the KB reader, the OAuth flow and the settings page's connection test alike.
describe('frappeRateLimiter', () => {
  it('shares one limiter per ERPNext origin', () => {
    const one = frappeRateLimiter('https://erp.example.com/')
    expect(frappeRateLimiter('https://ERP.example.com/some/path')).toBe(one)
    expect(frappeRateLimiter('https://other.example.com')).not.toBe(one)
  })

  it('allows the configured requests a minute, and waits at most 30 seconds for one', () => {
    expect(frappeRateLimiter('https://erp.example.com')).toMatchObject({
      limit: 60,
      windowMs: 60_000,
      maxWaitMs: 30_000,
    })
  })
})

describe('throughLimiter', () => {
  it('takes a slot, then sends', async () => {
    const limiter = recordingLimiter()
    const res = await throughLimiter(limiter, async () => {
      limiter.events.push('send')
      return answer(200)
    })
    expect(res.status).toBe(200)
    expect(limiter.events).toEqual(['acquire', 'send'])
  })

  // A 429 means the request was turned away, not run, so sending it once more is safe even for a
  // write. The pause holds every other caller of the site too.
  it('on a 429 holds the site for its Retry-After and sends once more', async () => {
    const limiter = recordingLimiter()
    const answers = [answer(429, { 'retry-after': '2' }), answer(200)]
    const res = await throughLimiter(limiter, async () => {
      limiter.events.push('send')
      return answers.shift()!
    })
    expect(res.status).toBe(200)
    expect(limiter.events).toEqual(['acquire', 'send', 'pause 2000', 'acquire', 'send'])
  })

  it('holds the site for a minute when the 429 names no Retry-After', async () => {
    const limiter = recordingLimiter()
    const answers = [answer(429), answer(200)]
    await throughLimiter(limiter, async () => answers.shift()!)
    expect(limiter.events).toContain('pause 60000')
  })

  it('hands back a second 429 rather than trying forever', async () => {
    const limiter = recordingLimiter()
    const res = await throughLimiter(limiter, async () => answer(429, { 'retry-after': '1' }))
    expect(res.status).toBe(429)
    expect(limiter.events.filter((e) => e === 'acquire')).toHaveLength(2)
  })
})

describe('frappeFetch', () => {
  it('waits for the limiter of the origin it calls', async () => {
    const asked: string[] = []
    const limiterFor = (url: string) => {
      asked.push(url)
      return recordingLimiter()
    }
    const fetchImpl = jest.fn(async () => answer(200))
    const limited = frappeFetch(fetchImpl as unknown as typeof fetch, limiterFor)
    await limited('https://erp.example.com/api/method/x', { method: 'POST' })
    expect(asked).toEqual(['https://erp.example.com/api/method/x'])
    expect(fetchImpl).toHaveBeenCalledWith('https://erp.example.com/api/method/x', {
      method: 'POST',
    })
  })
})
