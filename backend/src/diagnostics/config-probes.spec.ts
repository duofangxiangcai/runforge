import {
  cliProbes,
  harnessArtifactsProbe,
  secretsProbe,
  teamsProbe,
} from './config-probes'

const signal = new AbortController().signal

describe('harnessArtifactsProbe', () => {
  const FULL = {
    HARNESS_WORKSPACE_KIND: 'k8s-job',
    HARNESS_ARTIFACT_SECRET: 's',
    HARNESS_ARTIFACT_BASE_URL: 'http://b',
    HARNESS_REPO_URL_TEMPLATE: 't',
    HARNESS_RUNNER_IMAGE: 'i',
  }
  it('is not configured outside k8s-job', async () => {
    expect(await harnessArtifactsProbe({}).run(signal)).toMatchObject({ status: 'not-configured' })
  })
  it('is ok when all four keys are set', async () => {
    expect(await harnessArtifactsProbe(FULL).run(signal)).toEqual({ status: 'ok' })
  })
  it('fails naming exactly the missing keys', async () => {
    const env = { ...FULL, HARNESS_ARTIFACT_SECRET: '', HARNESS_RUNNER_IMAGE: undefined }
    expect(await harnessArtifactsProbe(env).run(signal)).toMatchObject({
      status: 'fail',
      reason: 'unset: HARNESS_ARTIFACT_SECRET, HARNESS_RUNNER_IMAGE',
    })
  })
})

describe('teamsProbe', () => {
  const URL = 'https://example.invalid/webhook/SECRET-PART'
  it('is not configured without a webhook', async () => {
    expect(await teamsProbe({}).run(signal)).toMatchObject({ status: 'not-configured' })
  })
  it('warns without the external base URL, never echoing the webhook', async () => {
    const r = await teamsProbe({ NOTIFICATION_TEAMS_WEBHOOK_URL: URL }).run(signal)
    expect(r).toMatchObject({ status: 'warn' })
    expect(JSON.stringify(r)).not.toContain('SECRET-PART')
  })
  it('is ok with both', async () => {
    const env = { NOTIFICATION_TEAMS_WEBHOOK_URL: URL, WORKBENCH_EXTERNAL_BASE_URL: 'https://wb' }
    const r = await teamsProbe(env).run(signal)
    expect(r).toEqual({ status: 'ok' })
  })
})

describe('secretsProbe', () => {
  it('warns when CONNECTOR_SECRET_KEY is unset', async () => {
    const r = await secretsProbe({}).run(signal)
    expect(r).toMatchObject({
      status: 'warn',
      reason: expect.stringContaining('stored credentials and settings cannot be persisted'),
    })
    expect(r).toMatchObject({ reason: expect.stringContaining('CONNECTOR_SECRET_KEY') })
    expect(JSON.stringify(r)).not.toContain('KB_WRITE_GRANT_SECRET')
  })
  it('counts the KB secrets only when the wiki writer is enabled', async () => {
    const r = await secretsProbe({ CONNECTOR_SECRET_KEY: 'k', KB_WIKI_BASE_URL: 'http://w' }).run(
      signal,
    )
    expect(r).toMatchObject({
      status: 'warn',
      reason: expect.stringContaining('KB_WRITE_GRANT_SECRET'),
    })
    expect(r).toMatchObject({ reason: expect.stringContaining('KB_WIKI_WEBHOOK_SECRET') })
  })
  it('is ok when everything needed is present', async () => {
    const env = {
      CONNECTOR_SECRET_KEY: 'k',
      KB_WIKI_BASE_URL: 'http://w',
      KB_WRITE_GRANT_SECRET: 'g',
      KB_WIKI_WEBHOOK_SECRET: 'h',
    }
    expect(await secretsProbe(env).run(signal)).toEqual({ status: 'ok' })
  })
})

describe('cliProbes', () => {
  it('reports the version line of a working binary', async () => {
    const probes = cliProbes({}, async () => 'git version 2.43.0')
    expect(probes.map((p) => p.id)).toEqual(['cli.git'])
    expect(await probes[0].run(signal)).toEqual({ status: 'ok', reason: 'git version 2.43.0' })
  })
  it('fails when the binary cannot run', async () => {
    const probes = cliProbes({}, async () => {
      throw new Error('ENOENT')
    })
    expect(await probes[0].run(signal)).toMatchObject({ status: 'fail' })
  })
  it('adds the agent CLIs for local runners and the process OCR runner', () => {
    const ids = (env: NodeJS.ProcessEnv) => cliProbes(env).map((p) => p.id)
    const all = ['cli.git', 'cli.claude', 'cli.opencode']
    expect(ids({ HARNESS_WORKSPACE_KIND: 'local-worktree' })).toEqual(all)
    expect(ids({ HARNESS_WORKSPACE_KIND: 'container' })).toEqual(all)
    expect(ids({ MR_REVIEW_OCR_RUNNER: 'process' })).toEqual(all)
    expect(ids({ HARNESS_WORKSPACE_KIND: 'k8s-job' })).toEqual(['cli.git'])
  })
})
