<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import { onBeforeUnmount, onMounted, ref } from 'vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { useI18n } from '@/i18n/composable'
  import ConnectorCard from '@/components/ConnectorCard.vue'
  import IntegrationsTab from '@/views/settings/IntegrationsTab.vue'
  import DiagnosticsTab from '@/views/settings/DiagnosticsTab.vue'
  import { useAuthStore } from '@/stores/auth'
  import { CONNECTORS } from '@/auth/connectors'
  import { demoToken } from '@/agent/runStatus'
  import type { ConnectorOutcomes } from '@/connectors/contract'
  import { createConnectorCredentialService } from '@/connectors/fetchProvider'
  import { createRequestSequence } from '@/utils/asyncGuard'

  const { t } = useI18n()
  // Baked in at build time by vite.config.ts; shows which commit is deployed.
  const commit = import.meta.env.VITE_COMMIT_SHA || 'dev'
  const auth = useAuthStore()

  // Tabs 2 and 3 are Admin-only (the backend enforces it too); everyone else sees today's page unchanged.
  const tab = ref('connections')
  const tabs = [
    { id: 'connections', label: t('settings.tabConnections') },
    { id: 'integrations', label: t('settings.tabIntegrations') },
    { id: 'diagnostics', label: t('settings.tabDiagnostics') },
  ]

  // The last connect outcome per system, read for all cards.
  const outcomes = ref<ConnectorOutcomes>({})
  // Leaving the page supersedes the read, so a late answer is not applied to an unmounted view.
  const outcomeReads = createRequestSequence()
  onBeforeUnmount(() => outcomeReads.cancel())
  // Read once on entry, and again when a card's popup Connect ends.
  async function readOutcomes() {
    const token = outcomeReads.begin()
    try {
      const read = await createConnectorCredentialService(() =>
        demoToken(auth.currentUser?.username),
      ).outcomes()
      if (outcomeReads.isCurrent(token)) outcomes.value = read
    } catch {
      // No outcome shown; the cards still work.
    }
  }
  onMounted(readOutcomes)
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader :title="$t('settings.title')" />
    </template>

    <!-- Element Plus ignores UiTabs' :tabs prop; pane children make the strip visible.
         The prop stays for the component test stub. -->
    <el-tabs
      v-if="auth.isAdmin"
      v-model="tab"
      :tabs="tabs"
      tab-type="section"
      :show-content="false"
      class="page-section"
      data-test="settings-tabs"
    >
      <el-tab-pane
        v-for="item in tabs"
        :key="item.id"
        :name="item.id"
        :label="item.label"
      />
    </el-tabs>

    <IntegrationsTab v-if="auth.isAdmin && tab === 'integrations'" />

    <DiagnosticsTab v-else-if="auth.isAdmin && tab === 'diagnostics'" />

    <template v-else>
      <el-alert
        type="info"
        :closable="false"
        class="page-section"
      >
        {{ $t('settings.note') }}
      </el-alert>

      <div class="settings__grid">
        <ConnectorCard
          v-for="c in CONNECTORS"
          :key="c.id"
          :connector="c"
          :outcome="outcomes[c.id as keyof ConnectorOutcomes]"
          @connected="readOutcomes"
        />
      </div>
    </template>

    <p
      class="settings__version"
      data-test="settings-version"
    >
      {{ $t('settings.version') }}: {{ commit }}
    </p>
  </AppPage>
</template>

<style scoped>
  .settings__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: var(--spacing-md);
    align-items: start;
  }

  .settings__version {
    margin-top: var(--spacing-md);
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }
</style>
