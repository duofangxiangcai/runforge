import { symlinkSync } from 'node:fs'

// Test-only helpers for suites that assert a POSIX property of the filesystem or the process model.
//
// CI checks out and runs on Linux, which is the platform that matters for what this backend asserts:
// file modes (0700 on a workspace, 0600 on a credential file, the executable bit on a git hook),
// symlinks, and killing a process GROUP. None of the three exists on Windows in a form these tests
// could observe: `stat().mode` reports 0o666 whatever was requested, creating a file symlink needs
// the SeCreateSymbolicLink privilege, and there are no process groups to signal. The same holds for
// a few file-system and TCP-stack properties: NTFS compares names case-insensitively, a directory
// with an open file in it cannot be renamed, and a client edition of Windows accepts about 232
// pending connections however large the listen backlog. A developer running the suite on a Windows
// checkout used to get a screenful of failures that said nothing about the code, which is worse
// than an honest skip: it trains everyone to ignore a red run.
//
// `!CI` is the second half of that bargain. A skip is acceptable as a local convenience and NOT as
// something a pipeline may decide for itself: on a Windows runner these tests would report as skips
// in a summary line and a green job, which is the false green this repo rejects elsewhere by
// design (`.gitlab-ci.yml` makes an unreachable database fail the job rather than skip the suite,
// and `core/kb/kb.module.spec.ts` says a quiet skip retires a MUST back to no coverage). With CI
// set, a platform that cannot run these tests fails loudly instead.
//
// Use these ONLY for a property that genuinely does not exist off POSIX, and keep the block as small
// as the property: a test that merely fails because a path was compared as a string belongs in
// `path.join`/`path.resolve`, not in here, and a describe with one Windows-hostile case among ten
// portable ones should be split rather than skipped whole.
const skipping = process.platform === 'win32' && !process.env.CI

export const describePosix = skipping ? describe.skip : describe
export const itPosix = skipping ? it.skip : it

/**
 * A symbolic link to a DIRECTORY that a Windows checkout can create as well, so a test that needs
 * one does not have to be skipped there. On POSIX the type argument is ignored and this is exactly
 * `symlinkSync(target, path)`. On Windows it makes a junction, which needs no privilege and which
 * Node reports as it reports a symlink: `lstat` and `readdir` say `isSymbolicLink()`, `stat` and
 * `realpath` follow it, `rm` removes the link and not what it points at, and a relative target
 * resolves against the link's directory. Two differences remain, so use it only where the test
 * observes neither: `readlink` answers an absolute path, and git for Windows does not see a junction
 * as a symlink (it reports the path as deleted). A link to a FILE has no unprivileged Windows
 * equivalent.
 */
export function symlinkDir(target: string, path: string): void {
  symlinkSync(target, path, 'junction')
}
