import {
  ASKPASS_SCRIPT,
  cloneArgs,
  cloneEnv,
  hasCredentials,
  isCleanUrlText,
  isCloneableUrl,
  rebuildCloneUrl,
  redactToken,
  TOKEN_ENV_VAR,
  withoutCredentials,
} from './git-clone'

const URL = 'https://gitlab.example.com/workbench-demo/ai-workbench.git'

describe('cloneArgs', () => {
  const args = cloneArgs(URL, 'develop', '/ws/1/repos/example-ai-workbench')

  it('clones shallow and single-branch', () => {
    expect(args).toContain('--depth')
    expect(args[args.indexOf('--depth') + 1]).toBe('1')
    expect(args).toContain('--single-branch')
    expect(args[args.indexOf('--branch') + 1]).toBe('develop')
  })

  // A token in argv is visible to any user on the same machine via `ps`. This assertion is that gate.
  it('carries no credential anywhere in the argument list', () => {
    expect(args.join(' ')).not.toContain('@')
    expect(args.join(' ')).not.toMatch(/token|PRIVATE-TOKEN|extraHeader/i)
  })

  it('neutralises any ambient credential helper', () => {
    const i = args.indexOf('-c')
    expect(args[i + 1]).toBe('credential.helper=')
  })

  // Without `--`, a url starting with `-` is treated by git as an option.
  it('terminates options before the url', () => {
    expect(args[args.indexOf('--') + 1]).toBe(URL)
  })
})

describe('cloneEnv', () => {
  const env = cloneEnv({ PATH: '/usr/bin' }, 'glpat-secret', '/tmp/askpass.sh')

  it('routes the credential through askpass, not the url', () => {
    expect(env.GIT_ASKPASS).toBe('/tmp/askpass.sh')
    expect(env[TOKEN_ENV_VAR]).toBe('glpat-secret')
  })

  // Without this, a bad credential leaves git hanging on an interactive prompt that never comes, and the request stalls forever.
  it('forbids an interactive prompt', () => {
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  })

  it('preserves the base environment', () => {
    expect(env.PATH).toBe('/usr/bin')
  })
})

describe('ASKPASS_SCRIPT', () => {
  it('answers the username prompt without leaking the token', () => {
    expect(ASKPASS_SCRIPT).toContain('Username')
    expect(ASKPASS_SCRIPT).toContain(TOKEN_ENV_VAR)
  })
})

// This group is the last pure-function gate for the token's "three nevers" (never into argv, never
// into .git/config, never into the database). The previous version had this logic in the service,
// covered only indirectly by service-level tests, so all three input shapes slipped through — hence
// pinning down every shape here.
describe('withoutCredentials', () => {
  it('leaves a clean url untouched, byte for byte', () => {
    expect(withoutCredentials('https://g/workbench-demo/api.git')).toBe(
      'https://g/workbench-demo/api.git',
    )
    expect(withoutCredentials('https://g:8443/workbench-demo/api.git#f')).toBe(
      'https://g:8443/workbench-demo/api.git#f',
    )
  })

  it('strips ordinary userinfo', () => {
    expect(withoutCredentials('https://oauth2:glpat-x@g/workbench-demo/api.git')).toBe(
      'https://g/workbench-demo/api.git',
    )
    expect(withoutCredentials('http://glpat-x@g/workbench-demo/api.git')).toBe(
      'http://g/workbench-demo/api.git',
    )
  })

  // `new URL` reads `oauth2:` as an opaque scheme, leaving username/password both empty — that is
  // exactly how the previous version let the token ride all the way into argv and the database.
  it('strips userinfo that has no scheme at all', () => {
    expect(withoutCredentials('oauth2:glpat-x@g/workbench-demo/api.git')).toBe(
      'g/workbench-demo/api.git',
    )
    expect(withoutCredentials('user:glpat-x@host.com/repo.git')).toBe('host.com/repo.git')
    expect(withoutCredentials('@g/x.git')).toBe('g/x.git')
    expect(withoutCredentials('glpat-x@g')).toBe('g')
  })

  // Stopping at the first @ would leave a residue like `ss@g:abc`.
  it('strips through to the last @ of the authority', () => {
    expect(withoutCredentials('https://u:p@ss@g:abc/x')).toBe('https://g:abc/x')
    expect(withoutCredentials('https://user%40x:glpat-x@g/r.git')).toBe('https://g/r.git')
  })

  it('never touches an @ that belongs to the path or the fragment', () => {
    expect(withoutCredentials('https://g/workbench-demo/@scope/pkg.git')).toBe(
      'https://g/workbench-demo/@scope/pkg.git',
    )
    expect(withoutCredentials('https://g/x.git#a@b')).toBe('https://g/x.git#a@b')
  })

  // The query string is dropped **wholesale**. The previous version was a blacklist that named names,
  // and `job_token` (GitLab's own CI token parameter), `private%5Ftoken` (compares against the
  // undecoded name), and `?x=1;private_token=…` (only splits on &) all slipped straight past it. A
  // clone url's query string has no legitimate use, so dropping it wholesale closes off this whole
  // class of hole instead of patching in a fourth one.
  it('drops the query string wholesale, whatever is in it', () => {
    expect(withoutCredentials('https://g/a.git?job_token=glpat-x')).toBe('https://g/a.git')
    expect(withoutCredentials('https://g/a.git?private%5Ftoken=glpat-x')).toBe('https://g/a.git')
    expect(withoutCredentials('https://g/a.git?x=1;private_token=glpat-x')).toBe('https://g/a.git')
    expect(withoutCredentials('https://g/a.git?PRIVATE_TOKEN=glpat-x&ref=main')).toBe(
      'https://g/a.git',
    )
    // Even a harmless parameter goes with it — this proves the implementation drops the whole thing rather than being yet another list.
    expect(withoutCredentials('https://g/a.git?ref=main')).toBe('https://g/a.git')
    expect(withoutCredentials('https://g/a.git?')).toBe('https://g/a.git')
    expect(withoutCredentials('https://g/x.git?to=a@b')).toBe('https://g/x.git')
    // The fragment stays: it comes after the query string and isn't part of it.
    expect(withoutCredentials('https://g/a.git?token=glpat-x#frag')).toBe('https://g/a.git#frag')
  })

  it('strips userinfo and the query in the same pass', () => {
    expect(
      withoutCredentials('https://oauth2:glpat-x@g/x.git?private_token=glpat-x&ref=main'),
    ).toBe('https://g/x.git')
  })

  it('leaves nothing token-shaped behind for any of these shapes', () => {
    const shapes = [
      'https://oauth2:glpat-x@g/workbench-demo/api.git',
      'oauth2:glpat-x@g/workbench-demo/api.git',
      'user:glpat-x@host.com/repo.git',
      'https://u:glpat-x@ss@g:abc/x',
      'https://g/workbench-demo/api.git?private_token=glpat-x',
      'https://g/a.git?job_token=glpat-x',
      'https://g/a.git?private%5Ftoken=glpat-x',
      'https://g/a.git?x=1;private_token=glpat-x',
      'https://glpat-x@g/x.git?token=glpat-x',
    ]
    for (const shape of shapes) {
      expect(withoutCredentials(shape)).not.toContain('glpat-x')
    }
  })
})

// The stripper (literal reading) and the allowlist (WHATWG) have to agree on what the string
// actually is, or this is the same class of hole all over again: WHATWG swallows leading and
// trailing whitespace and strips any tab/CR/LF wherever it sits, while the stripper doesn't touch a
// single character.
describe('isCleanUrlText', () => {
  it('accepts a url with no whitespace or control characters', () => {
    expect(isCleanUrlText('https://g/workbench-demo/api.git')).toBe(true)
  })

  it('refuses surrounding whitespace', () => {
    expect(isCleanUrlText('  https://g/x.git  ')).toBe(false)
    expect(isCleanUrlText('\thttps://g/x.git')).toBe(false)
    expect(isCleanUrlText('https://g/x.git\n')).toBe(false)
  })

  // WHATWG strips even a tab/CR/LF in the **middle**: `htt\tps://…` has a scheme in its eyes, but not in the stripper's.
  it('refuses embedded tabs, newlines and other control characters', () => {
    expect(isCleanUrlText('htt\tps://oauth2:glpat-x@g/x.git')).toBe(false)
    expect(isCleanUrlText('https://g/x\r\n.git')).toBe(false)
    expect(isCleanUrlText('https://g/x .git')).toBe(false)
    expect(isCleanUrlText(`https://g/x${String.fromCharCode(0)}.git`)).toBe(false)
    expect(isCleanUrlText(`https://g/x${String.fromCharCode(127)}.git`)).toBe(false)
  })

  // Backslash: WHATWG treats it as an authority terminator, curl/git don't. So
  // `https:///a\oauth2:tok@g/x.git` reads three different ways to three different parties — the
  // stripper returns it unchanged, `new URL` says the host is `a` with no userinfo, and git treats
  // `a\oauth2:tok` as userinfo and sends HTTP Basic to `g`. A legitimate clone url has no backslash in
  // it.
  it('refuses a backslash anywhere in the url', () => {
    expect(isCleanUrlText(String.raw`https:///a\oauth2:glpat-x@g/x.git`)).toBe(false)
    expect(isCleanUrlText(String.raw`https:/a\oauth2:glpat-x@g/x.git`)).toBe(false)
    expect(isCleanUrlText(String.raw`https://g/x\y.git`)).toBe(false)
    expect(isCleanUrlText(String.raw`https://g/x.git#a\b`)).toBe(false)
    expect(isCleanUrlText('\\')).toBe(false)
  })

  it('refuses an empty string', () => {
    expect(isCleanUrlText('')).toBe(false)
  })
})

describe('isCloneableUrl', () => {
  it('accepts http and https', () => {
    expect(isCloneableUrl('https://g/workbench-demo/api.git')).toBe(true)
    expect(isCloneableUrl('http://g:8443/workbench-demo/api.git')).toBe(true)
    expect(isCloneableUrl('HTTPS://G/x.git')).toBe(true)
  })

  // `git clone -- file:///…` does succeed, and the workspaces under the same root all belong to the
  // same uid: one session can clone another session's private source into itself and then have the CLI
  // read it out.
  it('refuses every other transport', () => {
    expect(isCloneableUrl('file:///etc/passwd')).toBe(false)
    expect(isCloneableUrl('file:///ws/9/repos/other')).toBe(false)
    expect(isCloneableUrl('ssh://git@g/x.git')).toBe(false)
    expect(isCloneableUrl('git://g/x.git')).toBe(false)
    expect(isCloneableUrl('ext::sh -c whoami')).toBe(false)
    expect(isCloneableUrl('/ws/9/repos/other')).toBe(false)
    expect(isCloneableUrl('g/workbench-demo/api.git')).toBe(false)
    expect(isCloneableUrl('')).toBe(false)
  })

  // Under WHATWG there is no way to construct an http url with no host at all: `https://` throws
  // outright, and `https:///x.git` eats the next segment as the host (measured: hostname = 'x.git').
  // Neither path lets an empty host through.
  it('refuses an http url with no host', () => {
    expect(isCloneableUrl('https://')).toBe(false)
    expect(isCloneableUrl('http://')).toBe(false)
  })

  // WHATWG treats every slash count the same for a special scheme, while the lexical stripper only
  // recognizes `://` — so after stripping the credential is still there untouched, and `new URL`
  // accepts all three of these shapes as valid https. Measured: git really does connect with the
  // credential attached.
  it('refuses a url the stripper could not read, whatever the slashes look like', () => {
    expect(isCloneableUrl('https:/oauth2:glpat-x@g/x.git')).toBe(false)
    expect(isCloneableUrl('https:///oauth2:glpat-x@g/x.git')).toBe(false)
    expect(isCloneableUrl('https:/\\oauth2:glpat-x@g/x.git')).toBe(false)
    expect(isCloneableUrl('https:///user:tok@g/a.git#frag')).toBe(false)
  })

  // The backslash family: `new URL` says these urls are completely normal (host='a', no userinfo),
  // the lexical stripper lets them through unchanged, and git sends `a\oauth2:tok` out as userinfo.
  // Whatever comes in after stripping still has to be refused.
  it('refuses the backslash family, before and after stripping', () => {
    const family = [
      String.raw`https:///a\oauth2:glpat-x@g/x.git`,
      String.raw`https:/a\oauth2:glpat-x@g/x.git`,
      String.raw`https:/\a\oauth2:glpat-x@g/x.git`,
      String.raw`http:/a\oauth2:glpat-x@g/x.git`,
      String.raw`https:/a\b\oauth2:glpat-x@g/x.git`,
      String.raw`https:/a\oauth2:glpat-x@g`,
      String.raw`https:/a\oauth2:glpat-x@g?q`,
      String.raw`https:/a\oauth2:glpat-x@g#f`,
      String.raw`https:/a\oauth2:glpat-x@g\x.git`,
    ]
    for (const url of family) {
      expect(isCloneableUrl(url)).toBe(false)
      expect(isCloneableUrl(withoutCredentials(url))).toBe(false)
    }
  })

  // A shape the stripper can read gets stripped and let through as usual — what's refused is "can't be stripped clean," not "once had a credential."
  it('still accepts a url whose credentials the stripper did remove', () => {
    expect(isCloneableUrl(withoutCredentials('https://oauth2:glpat-x@g/a.git'))).toBe(true)
    expect(isCloneableUrl(withoutCredentials('https://g/a.git?private_token=glpat-x'))).toBe(true)
    expect(isCloneableUrl('https://g/a.git')).toBe(true)
  })
})

// The url handed to git is rebuilt, not the text the user typed. This is the structural fix for
// this round: the earlier gates keep the various parsers from disagreeing with each other, and this
// one blocks the consequence of that disagreement — the misread segment never reaches argv.
describe('rebuildCloneUrl', () => {
  // The rebuild must never alter a legitimate clone url, or this fix would be a silent rewrite.
  it('leaves a legitimate clone url byte for byte', () => {
    const untouched = [
      'https://g/workbench-demo/api.git',
      'https://gitlab.example.com:8443/workbench-demo/api.git',
      'https://[2001:db8::1]/workbench-demo/api.git',
      'https://[::1]:8443/workbench-demo/api.git',
      'https://xn--r8jz45g.jp/workbench-demo/api.git',
      // Percent-encoding already in the path must not be decoded: unescaping `%2F` turns it into a different repository path.
      'https://g/workbench-demo/a%2Fb.git',
      'https://g/workbench-demo/%E4%B8%AD%E6%96%87.git',
      'https://g/workbench-demo/sub.group/api.git',
      'https://192.168.1.9/workbench-demo/api.git',
      'https://g/workbench-demo/Api.GIT',
    ]
    for (const url of untouched) {
      expect(rebuildCloneUrl(url)).toBe(url)
    }
  })

  // Only these few places change, and each one is measured to be equivalent as far as git is concerned
  // (the default port is the same port; scheme and host are both case-insensitive, while git itself
  // errors outright on `HTTPS://`; curl itself also converts IDN to punycode).
  it('only normalises in ways git treats as the same remote', () => {
    expect(rebuildCloneUrl('https://g:443/workbench-demo/api.git')).toBe(
      'https://g/workbench-demo/api.git',
    )
    expect(rebuildCloneUrl('http://g:80/workbench-demo/api.git')).toBe(
      'http://g/workbench-demo/api.git',
    )
    expect(rebuildCloneUrl('HTTPS://G/workbench-demo/api.git')).toBe(
      'https://g/workbench-demo/api.git',
    )
    expect(rebuildCloneUrl('https://例え.jp/workbench-demo/api.git')).toBe(
      'https://xn--r8jz45g.jp/workbench-demo/api.git',
    )
  })

  // Userinfo, the query string and the fragment are never carried out of the parse result — the
  // rebuild is itself a gate, and doesn't depend on the caller having already stripped things clean.
  it('never carries userinfo or a query string out of the parse', () => {
    expect(rebuildCloneUrl('https://g/a.git?ref=main')).toBe('https://g/a.git')
    expect(rebuildCloneUrl('https://g/a.git?private_token=glpat-x#f')).toBe('https://g/a.git')
  })

  // The fragment has no legitimate use for a clone url either, and it's just as much of an exit route:
  // `#oauth2:glpat-…@evil.com` goes straight into argv (visible to `ps`), into RepoRef.url, then into
  // the database, into the response body, into CONTEXT.md.
  it('drops the fragment, secrets and all', () => {
    expect(
      rebuildCloneUrl('https://git.example.com/team/api.git#oauth2:glpat-SECRET@evil.com'),
    ).toBe('https://git.example.com/team/api.git')
    expect(rebuildCloneUrl('https://g/workbench-demo/api.git#frag')).toBe(
      'https://g/workbench-demo/api.git',
    )
  })

  it('refuses to rebuild anything that is not a cloneable http(s) url', () => {
    expect(rebuildCloneUrl('file:///etc/passwd')).toBeNull()
    expect(rebuildCloneUrl('ssh://git@g/x.git')).toBeNull()
    expect(rebuildCloneUrl('oauth2:glpat-x@g/x.git')).toBeNull()
    expect(rebuildCloneUrl('https://oauth2:glpat-x@g/x.git')).toBeNull()
    expect(rebuildCloneUrl(String.raw`https:///a\oauth2:glpat-x@g/x.git`)).toBeNull()
    expect(rebuildCloneUrl('')).toBeNull()
  })
})

// Use the parser in reverse: after stripping, ask WHATWG "is there still a credential?" This is more
// reliable than having the stripper try to predict WHATWG's normalization rules — the latter has
// already lost three rounds in a row (opaque scheme, whitespace, slash count).
describe('hasCredentials', () => {
  it('sees userinfo whatever the slash count is', () => {
    expect(hasCredentials('https:/oauth2:glpat-x@g/x.git')).toBe(true)
    expect(hasCredentials('https:///oauth2:glpat-x@g/x.git')).toBe(true)
    expect(hasCredentials('https:/\\oauth2:glpat-x@g/x.git')).toBe(true)
    expect(hasCredentials('https://oauth2:glpat-x@g/x.git')).toBe(true)
  })

  it('sees a bare username with no password', () => {
    expect(hasCredentials('https://glpat-x@g/x.git')).toBe(true)
  })

  it('is false for a url with no userinfo', () => {
    expect(hasCredentials('https://g/a.git')).toBe(false)
    expect(hasCredentials('https://g/workbench-demo/@scope/pkg.git')).toBe(false)
    expect(hasCredentials('https://g/a.git#a@b')).toBe(false)
  })

  // Reaches no conclusion for a string it can't parse — that kind of url is refused outright by isCloneableUrl.
  it('is false for a string it cannot parse', () => {
    expect(hasCredentials('g/workbench-demo/api.git')).toBe(false)
    expect(hasCredentials('')).toBe(false)
  })
})

describe('redactToken', () => {
  // A real-length token (GitLab's PAT is 20+ characters). Whole-string replacement is only done for something this length — see the next test.
  const REAL = 'glpat-3f9K2mQ7zR1sT8vB0nYd'

  it('replaces every occurrence', () => {
    expect(redactToken(`fatal: ${REAL} rejected (${REAL})`, REAL)).toBe('fatal: *** rejected (***)')
  })

  it('also scrubs credentials embedded in a url', () => {
    expect(redactToken(`remote: https://oauth2:${REAL}@g/a.git failed`, REAL)).not.toContain(REAL)
  })

  // A token that's too short (mistyped, or the author only pasted in half of it) would turn the whole
  // error message into garbage: `t` would turn every letter t into `***`. And this text is exactly
  // RepoRef.error → response → CONTEXT.md, which renderContextMd hands to the model as **fact**; for
  // the author it's also the only diagnostic available. So a short token only scrubs the url, and
  // doesn't do a whole-string replacement.
  it('does not shred the message for a token too short to be one', () => {
    const message =
      "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled"
    expect(redactToken(message, 't')).toBe(message)
    expect(redactToken(message, 'glpat-x')).toBe(message)
  })

  // But a real-length token must not survive anywhere — the exemption above must not turn into a new leak surface.
  it('still redacts a real-length token everywhere it appears', () => {
    const text = `remote: https://oauth2:${REAL}@g/a.git failed; used ${REAL} twice: ${REAL}`
    expect(redactToken(text, REAL)).not.toContain(REAL)
  })

  it('is a no-op for an empty token', () => {
    expect(redactToken('plain message', '')).toBe('plain message')
  })
})
