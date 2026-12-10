import {
  AAD_SCOPE_CONNECTOR,
  AAD_SCOPE_TERMINAL,
  AAD_VERSION_BOUND,
  AAD_VERSION_LEGACY,
  credentialAad,
  open,
  openLegacyUnbound,
  parseMasterKey,
  parseOptionalMasterKey,
  seal,
} from './aes-gcm'
import { sealLegacyUnbound } from '../testing/legacy-seal'

const KEY_HEX = 'a'.repeat(64) // 32 bytes of 0xaa
const KEY = parseMasterKey(KEY_HEX)
// A representative row identity; the AAD is required, so every call site has to name one.
const AAD = credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'ssh-build01'])

describe('aes-gcm', () => {
  it('round-trips plaintext through seal/open', () => {
    const sealed = seal('-----BEGIN KEY-----\nsecret\n', KEY, AAD)
    expect(sealed.iv).toHaveLength(12)
    expect(open(sealed, KEY, AAD)).toBe('-----BEGIN KEY-----\nsecret\n')
  })

  it('fails to open with the wrong key', () => {
    const sealed = seal('hunter2', KEY, AAD)
    const wrong = parseMasterKey('b'.repeat(64))
    expect(() => open(sealed, wrong, AAD)).toThrow()
  })

  it('fails to open when the auth tag is tampered', () => {
    const sealed = seal('hunter2', KEY, AAD)
    sealed.authTag[0] ^= 0xff
    expect(() => open(sealed, KEY, AAD)).toThrow()
  })

  it('fails to open when the ciphertext is tampered', () => {
    const sealed = seal('hunter2', KEY, AAD)
    sealed.ciphertext[0] ^= 0xff
    expect(() => open(sealed, KEY, AAD)).toThrow()
  })

  it('rejects a malformed master key (fail closed)', () => {
    expect(() => parseMasterKey('too-short')).toThrow(/64 hex/)
    expect(() => parseMasterKey('')).toThrow(/64 hex/)
  })

  it('names the supplied env var in the failure message', () => {
    expect(() => parseMasterKey('too-short', 'CONNECTOR_SECRET_KEY')).toThrow(
      /CONNECTOR_SECRET_KEY/,
    )
    expect(() => parseMasterKey('too-short', 'CONNECTOR_SECRET_KEY')).toThrow(/64 hex/)
  })
})

// An UNSET key means "this feature is not deployed"; a MALFORMED one means "somebody tried to
// deploy it and got it wrong". Collapsing the two would turn a typo into a silently disabled
// credential store — the feature would look installed and quietly refuse to work.
describe('parseOptionalMasterKey', () => {
  it('reads an absent key as "not configured" rather than an error', () => {
    expect(parseOptionalMasterKey(undefined, 'TERMINAL_SECRET_KEY')).toBeNull()
  })

  it('treats an empty or blank value as absent, the way an unset env var arrives', () => {
    expect(parseOptionalMasterKey('', 'TERMINAL_SECRET_KEY')).toBeNull()
    expect(parseOptionalMasterKey('   ', 'TERMINAL_SECRET_KEY')).toBeNull()
  })

  it('still fails closed on a present-but-malformed key', () => {
    expect(() => parseOptionalMasterKey('too-short', 'CONNECTOR_SECRET_KEY')).toThrow(
      /CONNECTOR_SECRET_KEY/,
    )
    expect(() => parseOptionalMasterKey('too-short', 'CONNECTOR_SECRET_KEY')).toThrow(/64 hex/)
  })

  it('returns a usable key when one is configured', () => {
    const key = parseOptionalMasterKey(KEY_HEX, 'TERMINAL_SECRET_KEY')
    expect(key).toHaveLength(32)
    expect(open(seal('hunter2', key as Buffer, AAD), key as Buffer, AAD)).toBe('hunter2')
  })
})

// REQ: a sealed credential must be bound to the ROW it belongs to, not merely to the master key.
// Every row in terminal_credential / connector_credential is sealed under the same key, so without
// Associated Data the GCM tag proves "made with the master key" and nothing about who it was for.
// Anyone able to WRITE the credential table — SQL injection, a DBA, a restored backup, a buggy
// migration — can copy a victim's ciphertext/iv/auth_tag triple into their own row, whose `owner`
// column then passes every application-level ownership check.
describe('aes-gcm AAD binding', () => {
  const WANG = credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'ssh-build01'])
  const MALLORY = credentialAad(AAD_SCOPE_TERMINAL, ['mallory', 'ssh-build01'])

  it('round-trips plaintext sealed and opened under the same AAD', () => {
    const sealed = seal('hunter2', KEY, WANG)
    expect(sealed.iv).toHaveLength(12)
    expect(open(sealed, KEY, WANG)).toBe('hunter2')
  })

  it("refuses a blob copied out of the victim's row into the attacker's own row", () => {
    const victimBlob = seal('hunter2', KEY, WANG)
    // Mallory writes wang's triple into her own row and opens it as herself. The row identity is
    // authenticated, so the tag check fails instead of handing back wang's secret.
    expect(() => open(victimBlob, KEY, MALLORY)).toThrow()
  })

  it('refuses a blob copied between the two credential tables', () => {
    const sealed = seal('hunter2', KEY, credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'erpnext']))
    const asConnector = credentialAad(AAD_SCOPE_CONNECTOR, ['wang', 'erpnext'])
    expect(() => open(sealed, KEY, asConnector)).toThrow()
  })

  it('does not open a bound blob on the legacy unbound path', () => {
    const sealed = seal('hunter2', KEY, WANG)
    expect(() => openLegacyUnbound(sealed, KEY)).toThrow()
  })

  it('does not open a legacy unbound blob with an AAD', () => {
    const legacy = sealLegacyUnbound('hunter2', KEY)
    expect(openLegacyUnbound(legacy, KEY)).toBe('hunter2')
    expect(() => open(legacy, KEY, WANG)).toThrow()
  })

  it('pins the schema versions the stores write and read', () => {
    expect(AAD_VERSION_LEGACY).toBe(0)
    expect(AAD_VERSION_BOUND).toBe(1)
  })
})

// The AAD is concatenated from values a user controls (owner names, authRefs, connector ids). If a
// separator inside one part could be read as the separator between two parts, two different rows
// would produce the same AAD and a blob would move freely between them — which is the whole defect
// the AAD exists to close.
describe('credentialAad', () => {
  it('cannot be made ambiguous by a separator inside one of the parts', () => {
    expect(credentialAad(AAD_SCOPE_TERMINAL, ['a:b', 'c'])).not.toBe(
      credentialAad(AAD_SCOPE_TERMINAL, ['a', 'b:c']),
    )
    expect(credentialAad(AAD_SCOPE_TERMINAL, ['a|b', 'c'])).not.toBe(
      credentialAad(AAD_SCOPE_TERMINAL, ['a', 'b|c']),
    )
  })

  it('keeps the two credential scopes apart for identical parts', () => {
    expect(credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'x'])).not.toBe(
      credentialAad(AAD_SCOPE_CONNECTOR, ['wang', 'x']),
    )
  })

  it('is stable for the same scope and parts, so a stored row keeps opening', () => {
    expect(credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'x'])).toBe(
      credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'x']),
    )
  })

  it('carries a scheme tag, so a future scheme can be told apart from this one', () => {
    expect(credentialAad(AAD_SCOPE_TERMINAL, ['wang', 'x'])).toContain('example.credential.v1')
  })
})
