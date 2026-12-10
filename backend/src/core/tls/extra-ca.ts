import { readFileSync } from 'node:fs'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'

// Some intranet hosts (cids-erpnext) serve their leaf certificate without the public Sectigo
// intermediate, so Node's default trust store can't build the chain. NODE_EXTRA_CA_CERTS fixes
// that but only works as a *real* process env var (read once at TLS init) — which manual
// `node dist/main` restarts kept forgetting. EXTRA_CA_CERT_FILE in `.env` does the same thing from
// inside the app: append the PEM(s) in the file to Node's default CA store for all TLS connections
// made after startup. This extends the public chain only — it does not blanket-trust private or
// self-signed certificates.

export function extraCaCertificates(
  caFile: string | undefined,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
  defaults: () => readonly string[] = () => getCACertificates('default'),
): string[] | null {
  const path = caFile?.trim()
  if (!path) return null
  return [...defaults(), readFile(path)]
}

// Returns true when an extra CA was installed. A bad path throws (fail loudly at startup rather
// than mysteriously failing TLS on the first ERPNext call).
export function installExtraCa(caFile = process.env.EXTRA_CA_CERT_FILE): boolean {
  const certs = extraCaCertificates(caFile)
  if (!certs) return false
  setDefaultCACertificates(certs)
  return true
}
