import { buildAdaptiveCard, TEAMS_TIMEOUT_MS, TeamsSender } from './teams.sender'

const config = {
  webhookUrl: 'https://flow.example/hook',
  externalBaseUrl: 'https://workbench.example',
}

describe('buildAdaptiveCard', () => {
  it('builds an absolute action URL from the configured base', () => {
    const card = JSON.stringify(
      buildAdaptiveCard({
        title: 't',
        summary: 's',
        link: '/manual-tasks?id=v-9',
        base: config.externalBaseUrl,
      }),
    )
    expect(card).toContain('https://workbench.example/manual-tasks?id=v-9')
  })

  it('omits the action entirely when there is nothing to open', () => {
    // Teams drops a button whose URL is empty and reports nothing, so a card must never carry one.
    const card = JSON.stringify(
      buildAdaptiveCard({ title: 't', summary: 's', link: null, base: config.externalBaseUrl }),
    )
    expect(card).not.toContain('Action.OpenUrl')
  })
})

describe('TeamsSender', () => {
  it('posts the card to the configured webhook', async () => {
    const fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' })
    await new TeamsSender(config, fetch).send(
      { title: 'Approval overdue', summary: 'v-9 passed its deadline' },
      '/manual-tasks?id=v-9',
    )

    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://flow.example/hook')
    expect(JSON.parse(init.body).type).toBe('message')
  })

  it('raises on a non-2xx so the caller records a failure rather than a delivery', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 502, text: async () => 'bad gateway' })
    await expect(
      new TeamsSender(config, fetch).send({ title: 't', summary: 's' }, null),
    ).rejects.toThrow('502')
  })

  // The drain asks this BEFORE sending, so that a deployment which never configured the Power
  // Automate flow records `skipped` rather than a failure plus six retries per notification.
  // Missing configuration is not an outage, and `send` throwing is the only signal there used to be.
  it('reports whether this deployment is wired to Teams at all', () => {
    const fetch = jest.fn()
    expect(new TeamsSender(config, fetch).isConfigured()).toBe(true)
    expect(new TeamsSender({ ...config, webhookUrl: null }, fetch).isConfigured()).toBe(false)
    expect(new TeamsSender({ ...config, webhookUrl: '' }, fetch).isConfigured()).toBe(false)
  })

  it('refuses to send when no webhook is configured', async () => {
    const fetch = jest.fn()
    await expect(
      new TeamsSender({ ...config, webhookUrl: null }, fetch).send(
        { title: 't', summary: 's' },
        null,
      ),
    ).rejects.toThrow(/not configured/i)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('TeamsSender timeout', () => {
  it('aborts a stalled send at the 15 s cap', async () => {
    // AbortSignal.timeout runs on a native timer that fake timers cannot advance: assert the cap,
    // then hand the sender a short one so the abort really fires.
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      timeout.mockRestore()
      return AbortSignal.timeout(20)
    })
    const stalled = jest.fn(
      (_url: string, init: Record<string, unknown>) =>
        new Promise<never>((_resolve, reject) =>
          (init.signal as AbortSignal).addEventListener('abort', () =>
            reject((init.signal as AbortSignal).reason),
          ),
        ),
    )
    await expect(
      new TeamsSender(
        { webhookUrl: 'https://teams.test/hook', externalBaseUrl: 'https://wb.test' },
        stalled,
      ).send({ title: 't', summary: 's' }, null),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(TEAMS_TIMEOUT_MS).toBe(15_000)
  })
})
