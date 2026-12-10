<script setup lang="ts">
  import { onBeforeUnmount, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import { diagnosticsService as svc } from '@/diagnostics/fetchProvider'
  import type { AccessReport } from '@/diagnostics/contract'
  import EnvInvestigatorPanel from '@/advisors/components/EnvInvestigatorPanel.vue'
  import DiagnosticsTable from '@/views/settings/DiagnosticsTable.vue'

  const { t } = useI18n()

  const report = ref<AccessReport | null>(null)
  const running = ref(false)
  const loadError = ref('')
  const investigating = ref(false)
  const runs = createRequestSequence()
  onBeforeUnmount(() => runs.cancel())

  async function run() {
    // The button is loading while a check runs; a second click is ignored.
    if (running.value) return
    const token = runs.begin()
    running.value = true
    loadError.value = ''
    try {
      const fresh = await svc.runMine()
      if (runs.isCurrent(token)) report.value = fresh
    } catch (e) {
      if (runs.isCurrent(token)) loadError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (runs.isCurrent(token)) running.value = false
    }
  }
</script>

<template>
  <section
    class="page-section"
    data-test="my-access"
  >
    <h2>{{ t('diagnostics.myAccess.title') }}</h2>
    <div class="my-access__bar">
      <el-button
        type="primary"
        :loading="running"
        data-test="my-access-run"
        @click="run"
      >
        {{ running ? t('diagnostics.myAccess.running') : t('diagnostics.myAccess.run') }}
      </el-button>
      <el-button
        data-test="my-access-investigate"
        :aria-expanded="investigating"
        @click="investigating = !investigating"
      >
        {{ investigating ? t('common.close') : t('envInvestigator.investigate') }}
      </el-button>
    </div>
    <EnvInvestigatorPanel v-if="investigating" />

    <LoadErrorAlert
      v-if="loadError"
      :title="t('diagnostics.myAccess.loadFailed')"
      :detail="loadError"
      @retry="run"
    />
    <p
      v-else-if="!report"
      class="muted"
      data-test="my-access-empty"
    >
      {{ t('diagnostics.myAccess.empty') }}
    </p>
    <DiagnosticsTable
      v-if="report"
      :checks="report.checks"
    />
  </section>
</template>

<style scoped>
  .my-access__bar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
  }
</style>
