// Pure parser, split out of clone-credential.ts (re-exported there) so the integration settings
// catalogue can validate HARNESS_REPO_URL_TEMPLATE without the credential module graph.
import { stripTrailingSlashes } from '../../core/util/trailing-slash'

const REPO_PLACEHOLDER = '{repo}'

// The deployment's `HARNESS_REPO_URL_TEMPLATE`, read once and strictly. The one parser for it: the
// k8s binding builds clone URLs with it (`repoCloneUrl`) and the clone-credential endpoint takes its
// forge from it (`readCloneCredentialConfig`, which runs at boot, so a template the binding would
// refuse is reported there and not first at a dispatch).
//
// Only one shape is accepted, `<origin>[/<path prefix>]/{repo}[.git]`. Anything else (no
// placeholder, two of them, a query or fragment after it, no parsable URL) is refused rather than
// guessed at. `base` is the part before `{repo}` WITHOUT any userinfo; `hadUserinfo` says whether
// the template carried one, which is only ever reported, never used.
export interface RepoTemplate {
  base: string
  origin: string
  hadUserinfo: boolean
}

export function parseRepoTemplate(template: string): RepoTemplate {
  const at = template.indexOf(REPO_PLACEHOLDER)
  const suffix = at < 0 ? '' : template.slice(at + REPO_PLACEHOLDER.length)
  if (at < 0 || template.includes(REPO_PLACEHOLDER, at + 1) || !['', '.git'].includes(suffix)) {
    throw new Error(
      'HARNESS_REPO_URL_TEMPLATE must end in "{repo}" or "{repo}.git" and name it exactly once',
    )
  }
  let url: URL
  try {
    url = new URL(template.slice(0, at))
  } catch {
    throw new Error('HARNESS_REPO_URL_TEMPLATE is not a URL before its "{repo}"')
  }
  const hadUserinfo = url.username !== '' || url.password !== ''
  url.username = ''
  url.password = ''
  return { base: stripTrailingSlashes(url.href), origin: url.origin, hadUserinfo }
}
