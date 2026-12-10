<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onMounted, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import ConnectionSettingsDialog from '@/terminal/components/ConnectionSettingsDialog.vue'
  import TerminalPane from '@/components/TerminalPane.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTerminalStore } from '@/stores/terminal'
  import { detach } from '@/utils/asyncGuard'
  import type { TabTarget } from '@/terminal/contract'

  // The real-terminal page (DESIGN-0022). One xterm UI; each tab picks a connection target — the local
  // **Mock FS** (REQ-0002 demo) or a saved **connection profile** (a real server over the governed SSH
  // proxy). Selecting a target does not change the tab model; the per-tab status reflects
  // connecting / connected / host-key refusal / over-limit / closed.
  const store = useTerminalStore()
  const { t } = useI18n()
  const settingsOpen = ref(false)
  const selectedTarget = ref<TabTarget>('mock')

  const targetOptions = computed(() => [
    { label: t('terminal.mockTargetLabel'), value: 'mock' },
    ...store.profiles.map((p) => ({
      label: t('terminal.targetLabel', { label: p.label, host: p.host }),
      value: p.id,
    })),
  ])

  function loadProfiles() {
    return store.loadProfiles(t)
  }

  onMounted(() => {
    // `loadProfiles()` records the message on the store and rethrows; this call site has no caller
    // to reject into, so it is where the rejection stops. Without this the page silently rendered a
    // target picker offering only the mock, as if the user had no profiles.
    detach(loadProfiles())
  })

  // UiTabs' TabItem shape; the label slot draws the status tag next to the title.
  const tabItems = computed(() => store.tabs.map((tab) => ({ id: tab.id, label: tab.title })))

  // Pending state for the button only; the store keeps no shared busy flag for this.
  const opening = ref(false)
  async function openTab() {
    if (opening.value) return
    opening.value = true
    try {
      await store.openTab(selectedTarget.value, t)
    } finally {
      opening.value = false
    }
  }

  function tabStatusType(status: string) {
    if (status === 'connected') return 'success'
    if (status === 'connecting') return 'info'
    if (status === 'host-key-mismatch' || status === 'over-limit' || status === 'error') {
      return 'danger'
    }
    return 'info'
  }

  function alertType(status: string): 'error' | 'warning' {
    return status === 'over-limit' ? 'warning' : 'error'
  }
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader :title="$t('terminal.title')">
        <template #actions>
          <el-select
            v-model="selectedTarget"
            class="target-select"
            :clearable="false"
          >
            <el-option
              v-for="opt in targetOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-button
            type="primary"
            :loading="opening"
            @click="openTab"
          >
            <AppIcon name="plus" />
            {{ $t('terminal.openTab') }}
          </el-button>
          <el-button
            type="primary"
            @click="settingsOpen = true"
          >
            <AppIcon name="cog" />
            {{ $t('terminal.connectionSettings') }}
          </el-button>
        </template>
      </PageHeader>
    </template>

    <!-- Profile CRUD failures. Above the tabs rather than inside one: they are about the profile
         list the target picker is built from, not about any single connection. -->
    <LoadErrorAlert
      v-if="store.error"
      data-test="terminal-error"
      :title="$t('common.loadFailed')"
      :detail="store.error"
      @retry="detach(loadProfiles())"
    />

    <el-empty
      v-if="store.tabs.length === 0"
      :description="$t('terminal.emptyDescription')"
    >
      <template #image>
        <AppIcon
          name="info"
          class="empty-icon"
        />
      </template>
    </el-empty>

    <template v-else>
      <!-- Tab strip only: the bodies below stay our own so a connected pane survives a tab switch
           (`v-show`), hence `show-content` off. UiTabs reports a close as `tab-delete` with the
           tab's id. The margin sits on our own wrapper: UiTabs (inheritAttrs: false) hands a
           `class` to its inner el-tabs, which does not carry this page's scoped-style attribute. -->
      <div class="tab-strip">
        <el-tabs
          :model-value="store.activeTabId ?? ''"
          :tabs="tabItems"
          :show-content="false"
          closable
          size="small"
          @update:model-value="(id: string | number) => store.setActive(String(id))"
          @tab-delete="(id: string | number) => store.closeTab(String(id))"
        >
          <template
            v-for="tab in store.tabs"
            #[`label-${tab.id}`]
            :key="tab.id"
          >
            <el-tag :type="tabStatusType(tab.status)">
              {{ $t(`terminal.status.${tab.status}`) }}
            </el-tag>
            <span class="tab__title">{{ tab.title }}</span>
          </template>
        </el-tabs>
      </div>

      <!-- Tab bodies: keep connected panes alive with v-show so scrollback survives tab switches. -->
      <div class="tab-body">
        <template
          v-for="tab in store.tabs"
          :key="tab.id"
        >
          <div
            v-show="tab.id === store.activeTabId"
            class="tab-body__inner"
          >
            <TerminalPane
              v-if="tab.status === 'connected' && store.session(tab.id)"
              :session="store.session(tab.id)!"
              @closed="store.markDisconnected(tab.id)"
            />
            <div
              v-else-if="tab.status === 'connecting'"
              class="tab-state"
            >
              <AppIcon
                name="spinner"
                spin
              />
              {{ $t('terminal.connectingTo', { title: tab.title }) }}
              <el-button
                @click="store.closeTab(tab.id)"
              >
                {{ $t('terminal.cancel') }}
              </el-button>
            </div>
            <el-alert
              v-else-if="
                tab.status === 'host-key-mismatch' ||
                tab.status === 'over-limit' ||
                tab.status === 'error'
              "
              :type="alertType(tab.status)"
              :title="
                tab.status === 'host-key-mismatch'
                  ? $t('terminal.hostKeyMismatch')
                  : tab.status === 'over-limit'
                    ? $t('terminal.sessionLimitReached')
                    : $t('terminal.connectionFailed')
              "
              :description="tab.message"
              :closable="false"
              show-icon
            />
            <div
              v-else
              class="tab-state"
            >
              {{ $t('terminal.sessionClosed') }}
              <el-button
                @click="store.closeTab(tab.id)"
              >
                {{ $t('terminal.dismiss') }}
              </el-button>
            </div>
          </div>
        </template>
      </div>
    </template>

    <ConnectionSettingsDialog v-model="settingsOpen" />
  </AppPage>
</template>

<style scoped>
  /* UiEmpty draws a small inline info glyph, not the library's 160px illustration. */
  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-empty__image) {
    width: 24px;
    height: 24px;
  }

  .target-select {
    min-width: 260px;
  }

  .tab-strip {
    margin-bottom: 0.6rem;
  }

  .tab__title {
    margin-left: 0.4rem;
  }

  .tab-body {
    min-height: 360px;
  }

  .tab-body__inner {
    height: 100%;
  }

  .tab-state {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 1rem;
    color: var(--el-text-color-secondary);
  }
</style>
