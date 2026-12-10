<script setup lang="ts">
  import { onBeforeUnmount, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { writeClipboard } from '@/composables/useCopy'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import { diagnosticsService as svc, reportText } from '@/diagnostics/fetchProvider'
  import type { DiagnosticCheck, DiagnosticsReport } from '@/diagnostics/contract'
  import EnvInvestigatorPanel from '@/advisors/components/EnvInvestigatorPanel.vue'
  import DiagnosticsTable from '@/views/settings/DiagnosticsTable.vue'

  const { t } = useI18n()

  // Baked in at build time by vite.config.ts.
  const frontendCommit: string = import.meta.env.VITE_COMMIT_SHA || ''

  const report = ref<DiagnosticsReport | null>(null)
  const running = ref(false)
  const loadError = ref('')
  const copied = ref(false)
  // The investigator panel; each "Ask about this" remounts it (the key) so it starts afresh.
  const panel = ref<{ key: number; question?: string } | null>(null)
  function investigate(question?: string) {
    panel.value = { key: (panel.value?.key ?? 0) + 1, question }
  }
  const ask = (c: DiagnosticCheck) => investigate(`${c.id}: ${c.reason ?? c.status}`)
  // A second click supersedes the run still in flight, so an older answer never lands last.
  const runs = createRequestSequence()
  onBeforeUnmount(() => runs.cancel())

  async function run() {
    const token = runs.begin()
    running.value = true
    copied.value = false
    loadError.value = ''
    try {
      const fresh = await svc.run(frontendCommit)
      if (!runs.isCurrent(token)) return
      report.value = fresh
    } catch (e) {
      if (!runs.isCurrent(token)) return
      loadError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (runs.isCurrent(token)) running.value = false
    }
  }

  async function copy() {
    if (!report.value) return
    if (await writeClipboard(reportText(report.value, frontendCommit))) copied.value = true
    else ElMessage.error(t('diagnostics.copyFailed'))
  }
</script>

<template>
  <div data-test="diagnostics-tab">
    <div class="diagnostics__bar">
      <el-button
        type="primary"
        :loading="running"
        data-test="diagnostics-run"
        @click="run"
      >
        {{ running ? t('diagnostics.running') : t('diagnostics.run') }}
      </el-button>
      <el-button
        data-test="diagnostics-investigate"
        @click="investigate()"
      >
        {{ t('envInvestigator.investigate') }}
      </el-button>
      <el-button
        v-if="report"
        data-test="diagnostics-copy"
        @click="copy"
      >
        {{ copied ? t('diagnostics.copied') : t('diagnostics.copy') }}
      </el-button>
    </div>

    <EnvInvestigatorPanel
      v-if="panel"
      :key="panel.key"
      :initial-question="panel.question"
    />

    <LoadErrorAlert
      v-if="loadError"
      :title="t('diagnostics.loadFailed')"
      :detail="loadError"
      @retry="run"
    />

    <p
      v-if="!report && !loadError"
      class="muted"
      data-test="diagnostics-empty"
    >
      {{ t('diagnostics.empty') }}
    </p>

    <template v-if="report">
      <p
        class="muted"
        data-test="diagnostics-version"
      >
        {{ t('diagnostics.version') }}: {{ frontendCommit || t('diagnostics.unknown') }} /
        {{ report.backendCommit ?? t('diagnostics.unknown') }} /
        {{ report.backendVersion ?? t('diagnostics.unknown') }} / {{ report.role }} /
        {{ report.ranAt }}
      </p>
      <DiagnosticsTable
        :checks="report.checks"
        askable
        @ask="ask"
      />
    </template>
  </div>
</template>

<style scoped>
  .diagnostics__bar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
  }
</style>
