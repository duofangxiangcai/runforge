<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { onMounted, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { useAuthStore } from '@/stores/auth'
  import { demoToken } from '@/agent/runStatus'
  import { createFetchNotificationProvider } from '@/notification/provider'
  import { isNotConfigured } from '@/notification/httpStatus'
  import type { KindPreference, Preference } from '@/notification/contract'

  // The preferences page (Task 7, `/notifications/preferences`): one row per notification kind, each
  // showing the resolved preference. Does not go through the notifications store at all -- the store's
  // produced surface (task-7-brief.md) is the inbox read/write path, and preferences are a separate
  // resolved-per-kind read this view owns on its own, the same posture UsersView.vue takes for its own
  // ad hoc /api/auth calls.
  //
  // A read-only kind (approval timeouts, per the interface spec) renders its control disabled WITH the
  // reason visible, never simply absent: a missing control reads as a bug, a disabled one with a
  // reason reads as a decision.
  //
  // Fix round 1, finding 2: a 503 here means the same thing it means on the store's own `count`/
  // `refresh` -- this deployment has no notification configuration, not a failure -- so this view's own
  // catch uses the SAME predicate (`isNotConfigured`, from `httpStatus.ts`) the store uses rather than
  // a second ad hoc status check that could silently drift from it.
  const { t } = useI18n()
  const auth = useAuthStore()
  const provider = createFetchNotificationProvider(() => demoToken(auth.currentUser?.username))

  const loading = ref(false)
  const available = ref(true)
  const error = ref<string | null>(null)
  const global = ref<Preference | null>(null)
  const kinds = ref<KindPreference[]>([])
  const savingKind = ref<string | null>(null)
  const savingGlobal = ref(false)

  async function load() {
    loading.value = true
    error.value = null
    try {
      const resolved = await provider.listPreferences()
      global.value = resolved.global
      kinds.value = resolved.kinds
      available.value = true
    } catch (err) {
      if (isNotConfigured(err)) {
        available.value = false
      } else {
        error.value = err instanceof Error ? err.message : String(err)
      }
    } finally {
      loading.value = false
    }
  }

  async function onToggleGlobal(enabled: boolean) {
    if (!global.value || global.value.all.readOnly) return
    savingGlobal.value = true
    try {
      global.value = await provider.updateGlobalPreference({ all: { enabled } })
    } catch {
      ElMessage.error(t('notification.preferences.saveFailed'))
    } finally {
      savingGlobal.value = false
    }
  }

  async function onToggleChannel(
    kind: KindPreference,
    channel: 'inbox' | 'teams',
    enabled: boolean,
  ) {
    if (kind.preference.all.readOnly) return
    savingKind.value = kind.kind
    try {
      const updated = await provider.updateKindPreference(kind.kind, {
        channels: { [channel]: { enabled } },
      })
      const idx = kinds.value.findIndex((k) => k.kind === kind.kind)
      if (idx !== -1)
        kinds.value = [...kinds.value.slice(0, idx), updated, ...kinds.value.slice(idx + 1)]
    } catch {
      ElMessage.error(t('notification.preferences.saveFailed'))
    } finally {
      savingKind.value = null
    }
  }

  // A channel absent from `preference.channels` falls back to the `all` toggle's own state, matching
  // the spec's own resolution rule -- never rendered as opted out just because no explicit row exists.
  function channelEnabled(pref: Preference, channel: 'inbox' | 'teams'): boolean {
    return pref.channels[channel]?.enabled ?? pref.all.enabled
  }

  function switchLabel(kind: KindPreference, channel: 'inbox' | 'teams'): string {
    return t('notification.preferences.switchLabel', {
      kind: kind.title,
      channel: t(
        channel === 'inbox'
          ? 'notification.preferences.channelInbox'
          : 'notification.preferences.channelTeams',
      ),
    })
  }

  onMounted(load)
</script>

<template>
  <AppPage :loading="loading">
    <template #header>
      <PageHeader :title="t('notification.preferences.title')" />
    </template>

    <!-- Same rule as the history page: a 503 is "not configured", never rendered as a failure. -->
    <el-empty
      v-if="!available"
      :description="t('notification.view.unavailable')"
    >
      <template #image>
        <AppIcon
          name="info"
          class="empty-icon"
        />
      </template>
    </el-empty>

    <template v-else>
      <LoadErrorAlert
        v-if="error"
        :title="t('notification.preferences.loadFailed')"
        :detail="error"
        @retry="load"
      />

      <el-card v-if="global && !error">
        <div class="notification-preferences__row">
          <span>{{ t('notification.preferences.global') }}</span>
          <el-switch
            :model-value="global.all.enabled"
            :disabled="global.all.readOnly || savingGlobal"
            :aria-label="t('notification.preferences.global')"
            @update:model-value="(v) => onToggleGlobal(Boolean(v))"
          />
        </div>
        <p
          v-if="global.all.readOnly"
          class="muted"
        >
          {{ t('notification.preferences.readOnlyReason') }}
        </p>
      </el-card>

      <WorkTable
        v-if="!error"
        :data="kinds"
        :columns="[
          { prop: 'title', label: t('common.name') },
          {
            prop: 'inbox',
            label: t('notification.preferences.channelInbox'),
            template: 'inbox',
            width: 140,
          },
          {
            prop: 'teams',
            label: t('notification.preferences.channelTeams'),
            template: 'teams',
            width: 140,
          },
        ]"
        row-key="kind"
        :show-filter-select="false"
        :show-pagination="false"
      >
        <template #empty>
          <span class="muted">{{ t('notification.preferences.empty') }}</span>
        </template>
        <template #inbox="{ row }">
          <el-switch
            :model-value="channelEnabled(row.preference, 'inbox')"
            :disabled="row.preference.all.readOnly || savingKind === row.kind"
            :aria-label="switchLabel(row, 'inbox')"
            @update:model-value="(v) => onToggleChannel(row, 'inbox', Boolean(v))"
          />
        </template>
        <template #teams="{ row }">
          <el-switch
            :model-value="channelEnabled(row.preference, 'teams')"
            :disabled="row.preference.all.readOnly || savingKind === row.kind"
            :aria-label="switchLabel(row, 'teams')"
            @update:model-value="(v) => onToggleChannel(row, 'teams', Boolean(v))"
          />
        </template>
      </WorkTable>
      <p
        v-if="kinds.some((k) => k.preference.all.readOnly)"
        class="muted"
      >
        {{ t('notification.preferences.readOnlyReason') }}
      </p>
    </template>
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

  .notification-preferences__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
</style>
