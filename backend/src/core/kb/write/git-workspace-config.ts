import { stripTrailingSlashes } from '../../util/trailing-slash'

// Configuration of the fetch-only git workspace (see `git-workspace.ts`).

export interface GitWorkspaceConfig {
  // The wiki platform's base URL, e.g. `https://gitlab.example.com`. A wiki's clone URL is
  // `<baseUrl>/<wiki>.wiki.git`.
  baseUrl: string
  // A directory the server owns, one subdirectory per chain.
  root: string
  // The wiki's default branch.
  branch: string
  // A READ credential, server-side only. It never reaches the clone, and the writer of D6 holds its
  // own write secret: this one cannot push (plan decision 1).
  token?: string
}

// Null means "this deployment cannot open a workspace", and the module then binds
// `UnavailableWorkspacePort` rather than a half-configured one. Only the base URL and the root are
// required: a wiki that needs no credential is a legitimate deployment, and the branch has a
// default.
export function parseGitWorkspaceConfig(
  get: (key: string) => string | undefined,
): GitWorkspaceConfig | null {
  const baseUrl = get('KB_WIKI_BASE_URL')?.trim()
  const root = get('KB_WRITE_WORKSPACE_ROOT')?.trim()
  if (!baseUrl || !root) {
    return null
  }
  const token = get('KB_WIKI_READ_TOKEN')?.trim()
  return {
    // A trailing slash is stripped so the clone URL keeps exactly one separator. `//` is a
    // different path to most servers and a redirect at best, and the same string is the prefix the
    // credential's config key is scoped to, so a stray slash would silently un-scope the header.
    baseUrl: stripTrailingSlashes(baseUrl),
    root,
    branch: get('KB_WIKI_BRANCH')?.trim() || 'main',
    // A blank token becomes absent rather than travelling as an empty header: an
    // `Authorization: Basic` with nothing behind it comes back as a permission failure, which sends
    // whoever reads the log after the wrong thing entirely.
    token: token || undefined,
  }
}
