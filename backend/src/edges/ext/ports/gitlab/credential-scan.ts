import { sha256Hex } from '../../../../core/util/sha256'
import { pathOrBasenameMatch } from '../port-support'

// credentialScan (EXT §2.3 pushUnitBranch, §6 credentialShapes; fix-5 NEW-4, Q-028). Pure. A hit
// needs CONTENT: every blob is scanned in full with the `content` patterns; a blob whose path matches
// a `paths` glob is additionally scanned with the `assignment` patterns. A path match alone never
// refuses.

export interface CredentialHit {
  path: string
  pattern: string
  fingerprint: string
}

export interface CredentialAllow {
  paths: Array<{ path: string; pattern?: string }>
  fingerprints: string[]
}

export interface CredentialShapes {
  paths: string[]
  content: Record<string, RegExp>
  assignment: Record<string, RegExp>
}

const PLACEHOLDER = String.raw`(?:""|''|<[^>]*>|\$\{[^}]*\}|changeme|example|dummy|x{3,}|\*{3,})`

export const DEFAULT_SHAPES: CredentialShapes = {
  paths: ['auth.json', '*credentials*', '.netrc', '.env*', '*.pem', 'id_rsa*', '*.key'],
  content: {
    'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    'gitlab-pat': /glpat-[0-9A-Za-z_-]{20}/g,
    'provider-key': /sk-[A-Za-z0-9]{20,}/g,
    'slack-token': /xox[bpas]-[0-9A-Za-z-]{10,}/g,
    'aws-key-id': /AKIA[0-9A-Z]{16}/g,
  },
  assignment: {
    // KEY = value with a secret-like key and a value that is not a placeholder (8+ chars).
    'secret-assignment': new RegExp(
      String.raw`(secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|client[_-]?secret)\s*[:=]\s*(?!${PLACEHOLDER}\s*$)["']?[^\s"']{8,}`,
      'gim',
    ),
    'netrc-password': /^\s*(?:machine\s+\S+\s+)?login\s+\S+\s+password\s+\S+/gim,
  },
}

export function fingerprintOf(path: string, pattern: string, matched: string): string {
  return (
    'cs1:' + sha256Hex(`${path}\u0000${pattern}\u0000${sha256Hex(Buffer.from(matched, 'latin1'))}`)
  )
}

// `content` is the blob as latin1 (one char per byte), so binary blobs scan without decoding errors.
export function scanBlob(
  path: string,
  content: string,
  shapes: CredentialShapes = DEFAULT_SHAPES,
): CredentialHit[] {
  const hits: CredentialHit[] = []
  const run = (name: string, re: RegExp): void => {
    const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    for (const m of content.matchAll(rx)) {
      hits.push({ path, pattern: name, fingerprint: fingerprintOf(path, name, m[0]) })
    }
  }
  for (const [name, re] of Object.entries(shapes.content)) run(name, re)
  if (shapes.paths.some((g) => pathOrBasenameMatch(g, path))) {
    for (const [name, re] of Object.entries(shapes.assignment)) run(name, re)
  }
  return hits
}

export function unallowed(hits: CredentialHit[], allow: CredentialAllow): CredentialHit[] {
  return hits.filter(
    (h) =>
      !allow.fingerprints.includes(h.fingerprint) &&
      !allow.paths.some(
        (a) =>
          pathOrBasenameMatch(a.path, h.path) &&
          (a.pattern === undefined || a.pattern === h.pattern),
      ),
  )
}
