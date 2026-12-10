import { execFile } from 'node:child_process'
import { harnessChildEnv } from '../core/kb/write/git-run'
import type { Probe, ProbeOutcome } from './diagnostics.types'

// Presence-only probes: they read the environment they are given (the settings-aware env) and reach
// nothing.

export type ExecVersion = (bin: string, signal: AbortSignal) => Promise<string>

const set = (v: string | undefined): boolean => !!v?.trim()
const missing = (env: NodeJS.ProcessEnv, keys: string[]): string[] =>
  keys.filter((k) => !set(env[k]))

export function harnessArtifactsProbe(env: NodeJS.ProcessEnv): Probe {
  return {
    id: 'harness.artifacts',
    category: 'runtime',
    label: 'Harness artifact store',
    run: async (): Promise<ProbeOutcome> => {
      if (env.HARNESS_WORKSPACE_KIND?.trim() !== 'k8s-job') {
        return { status: 'not-configured', reason: 'HARNESS_WORKSPACE_KIND is not k8s-job' }
      }
      const keys = missing(env, [
        'HARNESS_ARTIFACT_SECRET',
        'HARNESS_ARTIFACT_BASE_URL',
        'HARNESS_REPO_URL_TEMPLATE',
        'HARNESS_RUNNER_IMAGE',
      ])
      if (keys.length === 0) return { status: 'ok' }
      return {
        status: 'fail',
        reason: `unset: ${keys.join(', ')}`,
        hint: `Set ${keys.join(', ')}; without them the harness binding falls back to mock.`,
      }
    },
  }
}

export function teamsProbe(env: NodeJS.ProcessEnv): Probe {
  return {
    id: 'teams',
    category: 'config',
    label: 'Teams notifications',
    run: async (): Promise<ProbeOutcome> => {
      if (!set(env.NOTIFICATION_TEAMS_WEBHOOK_URL)) {
        return { status: 'not-configured', reason: 'NOTIFICATION_TEAMS_WEBHOOK_URL is unset' }
      }
      if (!set(env.WORKBENCH_EXTERNAL_BASE_URL)) {
        return {
          status: 'warn',
          reason:
            'WORKBENCH_EXTERNAL_BASE_URL is unset, so links in notifications point at localhost',
          hint: 'Set WORKBENCH_EXTERNAL_BASE_URL to the public URL of the workbench.',
        }
      }
      return { status: 'ok' }
    },
  }
}

export function secretsProbe(env: NodeJS.ProcessEnv): Probe {
  return {
    id: 'secrets',
    category: 'config',
    label: 'Required secrets',
    run: async (): Promise<ProbeOutcome> => {
      const problems: string[] = []
      // Always: the settings store, connector credentials and the advisor pseudonym map all seal
      // under it (core/settings/integration-settings.module.ts:22,
      // connector-credentials/connector-credentials.module.ts:75).
      if (!set(env.CONNECTOR_SECRET_KEY)) {
        problems.push(
          'CONNECTOR_SECRET_KEY is unset: stored credentials and settings cannot be persisted',
        )
      }
      // Only with the KB wiki writer: parseGitlabWikiWriterConfig (core/kb/write/gitlab-wiki-writer.ts:104)
      // returns null without the grant secret, and the wiki event hook (kb-api/kb-events.controller.ts:87)
      // refuses every delivery without the webhook secret. Both features hang on KB_WIKI_BASE_URL
      // (core/kb/write/kb-write.module.ts WRITER_KEYS).
      if (set(env.KB_WIKI_BASE_URL)) {
        if (!set(env.KB_WRITE_GRANT_SECRET)) {
          problems.push('KB_WRITE_GRANT_SECRET is unset: KB wiki writes are unavailable')
        }
        if (!set(env.KB_WIKI_WEBHOOK_SECRET)) {
          problems.push('KB_WIKI_WEBHOOK_SECRET is unset: wiki page events are refused')
        }
      }
      if (problems.length === 0) return { status: 'ok' }
      return {
        status: 'warn',
        reason: problems.join('; '),
        hint: 'Set the named variables (hex keys and random strings, never committed).',
      }
    },
  }
}

const defaultExec: ExecVersion = (bin, signal) =>
  new Promise((resolve, reject) => {
    // The allowlisted child env, like every spawn here: the CLIs never see this backend's own secrets.
    execFile(bin, ['--version'], { signal, env: harnessChildEnv() }, (err, stdout) => {
      // A plain Error with execFile's message; the probe reads nothing else of the failure.
      if (err) return reject(new Error(err.message, { cause: err }))
      resolve(String(stdout).trim().split('\n')[0] ?? '')
    })
  })

export function cliProbes(env: NodeJS.ProcessEnv, exec: ExecVersion = defaultExec): Probe[] {
  const agentClis =
    ['local-worktree', 'container'].includes(env.HARNESS_WORKSPACE_KIND?.trim() ?? '') ||
    env.MR_REVIEW_OCR_RUNNER?.trim() === 'process'
  return ['git', ...(agentClis ? ['claude', 'opencode'] : [])].map((bin) => ({
    id: `cli.${bin}`,
    category: 'runtime' as const,
    label: `${bin} CLI`,
    run: async (signal: AbortSignal): Promise<ProbeOutcome> => {
      try {
        return { status: 'ok', reason: await exec(bin, signal) }
      } catch (e) {
        return {
          status: 'fail',
          reason: `${bin} --version failed: ${e instanceof Error ? e.message : String(e)}`,
          hint: `Install ${bin} in the backend image or put it on PATH.`,
        }
      }
    },
  }))
}
