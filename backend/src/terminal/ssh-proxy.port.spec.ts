import type { ConnectionProfile } from './connection-profile'
import { HostKeyMismatchError, MockSshProxy } from './ssh-proxy.port'

const CRED = { kind: 'key' as const, value: 'unused' }

function profile(owner: string, hostKeyPolicy: 'strict' | 'tofu', host = 'build01') {
  return {
    id: 'prof-1',
    owner,
    label: 'Build',
    host,
    port: 22,
    sshUser: 'ci',
    authMethod: 'key',
    authRef: 'ssh-build01',
    hostKeyPolicy,
    createdAt: '',
    updatedAt: '',
  } satisfies ConnectionProfile
}

describe('MockSshProxy', () => {
  it("keeps tofu memory per owner: one owner's first sight vouches for nobody else", async () => {
    const proxy = new MockSshProxy()
    expect((await proxy.open(profile('wang', 'tofu'), CRED)).hostKey).toBe('trusted')
    expect((await proxy.open(profile('wang', 'strict'), CRED)).hostKey).toBe('ok')
    await expect(proxy.open(profile('becker', 'strict'), CRED)).rejects.toThrow(
      HostKeyMismatchError,
    )
    expect((await proxy.open(profile('becker', 'tofu'), CRED)).hostKey).toBe('trusted')
  })

  it('applies an out-of-band provisioned key to every owner and still refuses a mitm host', async () => {
    const proxy = new MockSshProxy()
    proxy.trust('build01')
    expect((await proxy.open(profile('becker', 'strict'), CRED)).hostKey).toBe('ok')
    proxy.trust('mitm-build01', 'host-key-for-build01')
    await expect(proxy.open(profile('wang', 'strict', 'mitm-build01'), CRED)).rejects.toThrow(
      HostKeyMismatchError,
    )
  })

  it('fires onClose exactly once when the channel is closed', async () => {
    const { channel } = await new MockSshProxy().open(profile('wang', 'tofu'), CRED)
    const onClose = jest.fn()
    channel.onClose(onClose)
    channel.close()
    channel.close()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('fires onClose once, on a later tick, when the proxy closes the session', async () => {
    const proxy = new MockSshProxy()
    const { sessionId, channel } = await proxy.open(profile('wang', 'tofu'), CRED)
    const onClose = jest.fn()
    channel.onClose(onClose)
    await proxy.close(sessionId)
    expect(onClose).not.toHaveBeenCalled()
    await new Promise((r) => setImmediate(r))
    await proxy.close(sessionId)
    channel.close()
    await new Promise((r) => setImmediate(r))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
