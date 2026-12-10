import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

// The logging switch in charts/backend: off by default everywhere, and when on, VictoriaLogs is
// pinned, isolated to the backend and placed like the backend. Helm is not run here; these are file
// reads, like foundation-manifests.spec.ts.
const CHART = join(__dirname, '..', '..', '..', '..', 'charts', 'backend')
const text = (...p: string[]): string => readFileSync(join(CHART, ...p), 'utf8')
const yaml = (...p: string[]): Record<string, any> => load(text(...p)) as Record<string, any>

describe('charts/backend logging', () => {
  it('is off by default and in both overlays', () => {
    expect(yaml('values.yaml').logging.enabled).toBe(false)
    expect(yaml('values-staging.yaml').logging).toEqual({ enabled: false })
    expect(yaml('values-production.yaml').logging).toEqual({ enabled: false })
  })

  it('pins the VictoriaLogs image through the proxy cache by digest', () => {
    const image = yaml('values.yaml').logging.victorialogs.image
    expect(image.registry).toBe('registry.example.com')
    expect(image.repository).toBe('dockerhub/victoriametrics/victoria-logs')
    // The version proven live, the same one ops/logging/victorialogs.sh runs.
    expect(image.version).toBe('v1.52.0')
    expect(text('..', '..', 'ops', 'logging', 'victorialogs.sh')).toContain('VERSION="v1.52.0"')
    expect(image.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(text('templates', 'victorialogs.yaml')).toContain('example-workbench-backend.pinnedRef')
    expect(text('templates', '_helpers.tpl')).toMatch(
      /define "example-workbench-backend\.pinnedRef"[\s\S]*?\^sha256:\[0-9a-f\]\{64\}\$/,
    )
  })

  const vl = text('templates', 'victorialogs.yaml')

  it('renders nothing unless logging.enabled', () => {
    expect(vl.startsWith('{{- if .Values.logging.enabled }}')).toBe(true)
    expect(vl.trimEnd().endsWith('{{- end }}')).toBe(true)
  })

  it('caps retention and disk', () => {
    expect(vl).toContain('-retentionPeriod={{ $vl.retentionPeriod }}')
    expect(vl).toContain('-retention.maxDiskSpaceUsageBytes={{ $vl.maxDiskSpaceUsage }}')
  })

  it('admits only the backend pods on 9428', () => {
    const policy = vl.slice(vl.indexOf('kind: NetworkPolicy'))
    expect(policy).toMatch(
      /ingress:\s+- from:\s+- podSelector:\s+matchLabels:\s+\{\{- include "example-workbench-backend\.selectorLabels" \. \| nindent 14 \}\}\s+ports:\s+- port: 9428/,
    )
  })

  it('names VictoriaLogs within 63 characters and mounts no service account token', () => {
    expect(vl).toContain('{{- $name := include "example-workbench-backend.victorialogsName" . }}')
    expect(text('templates', '_helpers.tpl')).toMatch(
      /define "example-workbench-backend\.victorialogsName" -\}\}\s*\{\{- printf "%s-victorialogs" \(include "example-workbench-backend\.fullname" \.\) \| trunc 63 \| trimSuffix "-" -\}\}/,
    )
    expect(vl).toMatch(/template:[\s\S]*?spec:[\s\S]*?automountServiceAccountToken: false/)
  })

  it('points the backend at the namespaced FQDN, which NO_PROXY bypasses', () => {
    const dep = text('templates', 'deployment.yaml')
    expect(dep).toContain(
      'value: {{ printf "http://%s.%s.svc.cluster.local:9428" (include "example-workbench-backend.victorialogsName" .) .Release.Namespace | quote }}',
    )
    // The suffix the URL relies on is in every overlay's NO_PROXY.
    for (const overlay of ['values-dev.yaml', 'values-staging.yaml', 'values-production.yaml'])
      expect(String(yaml(overlay).env.NO_PROXY).split(',')).toContain('.svc.cluster.local')
  })

  it('stamps each overlay into the env field of its log lines', () => {
    expect(yaml('values-staging.yaml').env.APP_ENV).toBe('staging')
    expect(yaml('values-production.yaml').env.APP_ENV).toBe('production')
  })

  it('keeps the LOG_USER_REF_KEY ExternalSecret entry as a commented example', () => {
    expect(text('values.yaml')).toMatch(
      /^ {4}# LOG_USER_REF_KEY: \{ key: [^,]+, property: \w+ \}$/m,
    )
    expect(yaml('values.yaml').externalSecret.data.LOG_USER_REF_KEY).toBeUndefined()
  })

  it('places VictoriaLogs like the backend', () => {
    for (const key of ['nodeSelector', 'tolerations', 'priorityClassName']) {
      expect(vl).toContain(`.Values.${key}`)
    }
  })

  it('derives LOG_DIR from persistence.mountPath and keeps the key in the secret', () => {
    const dep = text('templates', 'deployment.yaml')
    expect(dep).toContain('printf "%s/logs" .Values.persistence.mountPath')
    expect(dep).toContain('name: LOG_SYSTEM_ENABLED')
    expect(dep).toContain('name: LOG_VICTORIALOGS_URL')
    expect(dep).not.toContain('name: LOG_USER_REF_KEY')
    expect(yaml('ci', 'logging-on-values.yaml').logging.enabled).toBe(true)
  })
})
