import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

// The CI observer in charts/backend, its image jobs and its Dockerfile. Helm is not run here; these
// are file reads, like logging-chart.spec.ts.
const REPO = join(__dirname, '..', '..', '..', '..')
const text = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf8')
const yaml = (...p: string[]): Record<string, any> => load(text(...p)) as Record<string, any>
const chart = (...p: string[]): string => text('charts', 'backend', ...p)

describe('charts/backend ci-observer', () => {
  it('is off by default and in every overlay', () => {
    expect(yaml('charts', 'backend', 'values.yaml').ciObserver.enabled).toBe(false)
    for (const overlay of ['values-dev.yaml', 'values-staging.yaml', 'values-production.yaml'])
      expect(yaml('charts', 'backend', overlay).ciObserver?.enabled ?? false).toBe(false)
  })

  it('budgets the observer at 10m/64Mi requests and 200m/128Mi limits', () => {
    expect(yaml('charts', 'backend', 'values.yaml').ciObserver.resources).toEqual({
      requests: { cpu: '10m', memory: '64Mi' },
      limits: { cpu: '200m', memory: '128Mi' },
    })
  })

  it('leaves the image tag to image.tag, so helm-push keeps its one tag key', () => {
    const values = yaml('charts', 'backend', 'values.yaml')
    expect(values.ciObserver.image.tag).toBeUndefined()
    expect(chart('templates', '_helpers.tpl')).toMatch(
      /define "example-workbench-backend\.ciObserverImage"[\s\S]*?\$tag := \.Values\.image\.tag/,
    )
  })

  it('renders nothing unless ciObserver.enabled', () => {
    for (const file of ['ci-observer.yaml', 'ci-observer-secret.yaml']) {
      const t = chart('templates', file)
      expect(
        t.startsWith('{{- if and .Values.ciObserver.enabled') ||
          t.startsWith('{{- if .Values.ciObserver.enabled }}'),
      ).toBe(true)
      expect(t.trimEnd().endsWith('{{- end }}')).toBe(true)
    }
  })

  it('switches the backend on with the same token Secret, only when enabled', () => {
    const dep = chart('templates', 'deployment.yaml')
    expect(dep).toMatch(
      /\{\{- if \.Values\.ciObserver\.enabled \}\}\s+[^]*?name: CI_OBSERVER_ENABLED\s+value: "true"[^]*?name: CI_OBSERVER_TOKEN[^]*?ciObserverSecretName[^]*?\{\{- end \}\}/,
    )
  })

  it('generates the token once and keeps it across upgrades', () => {
    const secret = chart('templates', 'ci-observer-secret.yaml')
    expect(secret).toContain('lookup "v1" "Secret"')
    expect(secret).toContain('randAlphaNum 48')
    expect(secret).toContain('CI_OBSERVER_TOKEN')
  })

  const obs = chart('templates', 'ci-observer.yaml')

  it('runs one hardened replica with probes on /healthz', () => {
    expect(obs).toContain('replicas: 1')
    expect(obs).toContain('readOnlyRootFilesystem: true')
    expect(obs).toContain('drop: ["ALL"]')
    expect(obs).toContain('runAsNonRoot: true')
    expect(obs).toContain('automountServiceAccountToken: false')
    expect(obs.match(/path: \/healthz/g)).toHaveLength(2)
  })

  it('gives its pods their own name label so the backend Service never selects them', () => {
    expect(obs).toMatch(
      /template:\s+metadata:\s+labels:\s+\{\{- include "example-workbench-backend\.ciObserverSelectorLabels"/,
    )
    expect(chart('templates', '_helpers.tpl')).toMatch(
      /define "example-workbench-backend\.ciObserverSelectorLabels" -\}\}\s*app\.kubernetes\.io\/name: \{\{ include "example-workbench-backend\.ciObserverName"/,
    )
  })

  it('points at the backend by FQDN and sets NODE_USE_ENV_PROXY with the proxy', () => {
    expect(obs).toContain('"http://%s.%s.svc.cluster.local:%v"')
    expect(obs).toMatch(
      /with \$co\.proxy\.url[^]*?name: NODE_USE_ENV_PROXY\s+value: "1"[^]*?name: HTTPS_PROXY/,
    )
  })

  it('closes egress to DNS, the backend port and the proxy', () => {
    const policy = obs.slice(obs.indexOf('kind: NetworkPolicy'))
    expect(policy).toContain('- Egress')
    expect(policy).not.toContain('- Ingress')
    expect(policy).toContain('.Values.service.targetPort')
    expect(policy).toContain('$co.networkPolicy.proxyCidr')
  })

  it('is scraped by a ServiceMonitor that selects the observer Service only', () => {
    expect(obs).toMatch(/kind: ServiceMonitor[^]*?app\.kubernetes\.io\/component: ci-observer/)
  })
})

describe('ci-observer image and jobs', () => {
  const ci = yaml('.gitlab-ci.yml')

  it('builds, scans and pushes through the Foundation templates like the backend', () => {
    expect(ci['build-image:ci-observer'].extends).toBe('.rz-build-image')
    expect(ci['build-image:ci-observer'].variables.RZ_DOCKERFILE).toBe(
      'backend/ci-observer.Dockerfile',
    )
    expect(ci['build-image:ci-observer'].variables.RZ_BUILD_CONTEXT).toBe(
      ci['build-image:backend'].variables.RZ_BUILD_CONTEXT,
    )
    expect(ci['build-image:ci-observer'].rules).toEqual(ci['build-image:backend'].rules)
    expect(ci['scan-image:ci-observer'].variables.RZ_TRIVY_EXTRA_ARGS).toBeUndefined()
    expect(ci['push-image:ci-observer'].needs).toEqual(
      expect.arrayContaining(['build-image:ci-observer', 'scan-image:ci-observer']),
    )
    const push = ci['push-image:ci-observer'].variables
    expect(yaml('charts', 'backend', 'values.yaml').ciObserver.image.repository).toBe(
      `${push.HARBOR_PROJECT}/${push.IMAGE_NAME}`,
    )
  })

  it('publishes the chart only after the observer tag exists', () => {
    expect(ci['helm-push:backend'].needs).toEqual(
      expect.arrayContaining(['push-image:ci-observer']),
    )
  })

  it('checks the import boundary in the merge request from a dist copy', () => {
    const script = (ci['ci-observer:self-check'].script as string[]).join('\n')
    expect(ci['ci-observer:self-check'].stage).toBe('test')
    expect(script).toContain('mktemp -d')
    expect(script).toContain('node dist/ci-observer/main.js --self-check')
  })

  const dockerfile = text('backend', 'ci-observer.Dockerfile')

  it('ships dist alone on non-root Alpine Node 22 without a package manager', () => {
    expect(dockerfile).toContain('FROM node:22-alpine AS runtime')
    expect(dockerfile).toContain('apk upgrade --no-cache')
    expect(dockerfile).toContain('rm -rf /usr/local/lib/node_modules')
    expect(dockerfile).toContain('USER 65532:65532')
    expect(dockerfile).toContain('node dist/ci-observer/main.js --self-check')
    expect(dockerfile).not.toMatch(/COPY --from=build \/app\/node_modules/)
    expect(dockerfile).toContain(
      'ENTRYPOINT ["node", "--max-old-space-size=64", "dist/ci-observer/main.js"]',
    )
  })
})
