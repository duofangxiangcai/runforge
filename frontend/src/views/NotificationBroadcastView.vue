<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref } from 'vue'
  import { ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import { useAuthStore } from '@/stores/auth'
  import { ApiError, apiFetch } from '@/api'

  // The administrator broadcast (Task 8, `/notifications/broadcast`): audience, title, summary, an
  // optional in-app link, a "also post to Teams" toggle, a preview, and send.
  //
  // This view talks to `/api/notifications/broadcast` directly rather than through
  // `src/notification/provider.ts` / `contract.ts` — NotificationPreferencesView.vue already
  // establishes that posture for a page whose own read/write shape does not belong to the inbox
  // surface those files own.
  //
  // Admin-gating here is a convenience, not the boundary: `BroadcastController` refuses a non-Admin
  // with 403 server-side (the real gate), the same posture `/workflow-descriptors` takes — this view
  // only avoids showing a form nobody but an Admin could submit.
  const { t } = useI18n()
  const auth = useAuthStore()

  type AudienceKind = 'everyone' | 'role'

  const audienceKind = ref<AudienceKind>('everyone')
  const role = ref('')
  const title = ref('')
  const summary = ref('')
  const link = ref('')
  const postToTeams = ref(false)

  const sending = ref(false)
  const errorMessage = ref<string | null>(null)
  const accepted = ref<{ recipients: number } | null>(null)

  // The roles UsersView offers (the backend's KNOWN_ROLES); a free-text role could never match.
  // Values stay the backend's exact role names; only the visible labels are translated.
  const roleOptions = computed(() =>
    [
      { value: 'Admin', labelKey: 'notification.broadcast.roleAdmin' },
      { value: 'DE Developer', labelKey: 'notification.broadcast.roleDeDeveloper' },
      { value: 'CN Developer', labelKey: 'notification.broadcast.roleCnDeveloper' },
      { value: 'Viewer', labelKey: 'notification.broadcast.roleViewer' },
    ].map((r) => ({ value: r.value, label: t(r.labelKey) })),
  )

  const audienceOptions = computed(() => [
    { label: t('notification.broadcast.audienceEveryone'), value: 'everyone' },
    { label: t('notification.broadcast.audienceRole'), value: 'role' },
  ])

  const audienceLabel = computed(() => {
    if (audienceKind.value === 'everyone') return t('notification.broadcast.audienceEveryone')
    const chosen = roleOptions.value.find((o) => o.value === role.value.trim())
    return chosen?.label ?? t('notification.broadcast.roleNotSet')
  })

  const channelsLabel = computed(() =>
    postToTeams.value
      ? t('notification.broadcast.channelsInboxTeams')
      : t('notification.broadcast.channelsInboxOnly'),
  )

  const canSend = computed(() => {
    if (title.value.trim().length === 0 || title.value.trim().length > 120) return false
    if (summary.value.trim().length === 0 || summary.value.trim().length > 2000) return false
    if (audienceKind.value === 'role' && role.value.trim().length === 0) return false
    return true
  })

  function statusMessage(status: number): string {
    if (status === 400) return t('notification.broadcast.errorRefused')
    if (status === 403) return t('notification.broadcast.errorForbidden')
    if (status === 409) return t('notification.broadcast.errorConflict')
    return t('notification.broadcast.errorGeneric')
  }

  async function send(): Promise<void> {
    if (!canSend.value || sending.value) return
    try {
      await ElMessageBox.confirm(
        t('notification.broadcast.confirmBody', {
          title: title.value.trim(),
          audience: audienceLabel.value,
          channels: channelsLabel.value,
        }),
        t('notification.broadcast.confirmTitle'),
      )
    } catch {
      return
    }
    sending.value = true
    errorMessage.value = null
    accepted.value = null
    try {
      const body: Record<string, unknown> = {
        audience:
          audienceKind.value === 'everyone'
            ? { kind: 'everyone' }
            : { kind: 'role', role: role.value.trim() },
        title: title.value.trim(),
        summary: summary.value.trim(),
        channels: postToTeams.value ? ['inbox', 'teams'] : ['inbox'],
      }
      const trimmedLink = link.value.trim()
      if (trimmedLink) body.link = trimmedLink

      try {
        accepted.value = await apiFetch<{ dedupeKey: string; recipients: number }>(
          '/api/notifications/broadcast',
          { method: 'POST', body, errorText: 'status' },
        )
      } catch (e) {
        // The wording is the page's own, keyed by status (a refusal, a conflict), never the raw body.
        if (!(e instanceof ApiError) || (e.kind !== 'http' && e.kind !== 'auth')) throw e
        throw new Error(statusMessage(e.status))
      }
      if (!accepted.value) throw new Error(statusMessage(200))
      title.value = ''
      summary.value = ''
      link.value = ''
    } catch (err) {
      errorMessage.value =
        err instanceof Error ? err.message : t('notification.broadcast.errorGeneric')
    } finally {
      sending.value = false
    }
  }
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader :title="t('notification.broadcast.title')" />
    </template>

    <el-empty
      v-if="!auth.isAdmin"
      :description="t('notification.broadcast.adminRequired')"
    >
      <template #image>
        <AppIcon
          name="info"
          class="empty-icon"
        />
      </template>
    </el-empty>

    <template v-else>
      <el-alert
        v-if="errorMessage"
        type="error"
        :title="errorMessage"
        closable
        @close="errorMessage = null"
      />
      <el-alert
        v-if="accepted"
        type="success"
        :title="t('notification.broadcast.queued', { count: accepted.recipients })"
      />

      <el-card class="broadcast-card">
        <template #header>
          <span class="card-title">{{ t('notification.broadcast.composeTitle') }}</span>
        </template>
        <el-form-item :label="t('notification.broadcast.audienceLabel')">
          <el-radio-group
            v-model="audienceKind"
            is-button
          >
            <el-radio-button
              v-for="opt in audienceOptions"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </el-radio-button>
          </el-radio-group>
        </el-form-item>

        <el-form-item
          v-if="audienceKind === 'role'"
          :label="t('notification.broadcast.roleLabel')"
          required
        >
          <el-select
            v-model="role"
            :placeholder="t('notification.broadcast.rolePlaceholder')"
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in roleOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>

        <el-form-item
          :label="t('notification.broadcast.titleLabel')"
          required
        >
          <el-input
            v-model="title"
            :maxlength="120"
            show-word-limit
            :placeholder="t('notification.broadcast.titlePlaceholder')"
          />
        </el-form-item>

        <el-form-item
          :label="t('notification.broadcast.summaryLabel')"
          required
        >
          <el-input
            v-model="summary"
            type="textarea"
            :rows="4"
            :maxlength="2000"
            show-word-limit
            :placeholder="t('notification.broadcast.summaryPlaceholder')"
          />
        </el-form-item>

        <el-form-item :label="t('notification.broadcast.linkLabel')">
          <el-input
            v-model="link"
            :placeholder="t('notification.broadcast.linkPlaceholder')"
          />
        </el-form-item>

        <el-form-item :label="t('notification.broadcast.teamsLabel')">
          <el-switch v-model="postToTeams" />
        </el-form-item>
      </el-card>

      <el-card class="broadcast-card">
        <template #header>
          <span class="card-title">{{ t('notification.broadcast.previewTitle') }}</span>
        </template>
        <div class="broadcast-preview">
          <p class="broadcast-preview__audience">
            {{ t('notification.broadcast.previewAudience', { audience: audienceLabel }) }}
          </p>
          <p class="broadcast-preview__title">
            {{ title || t('notification.broadcast.previewNoTitle') }}
          </p>
          <p class="broadcast-preview__summary">
            {{ summary || t('notification.broadcast.previewNoSummary') }}
          </p>
          <p
            v-if="link.trim()"
            class="broadcast-preview__link"
          >
            {{ t('notification.broadcast.previewLink', { link: link.trim() }) }}
          </p>
          <p class="broadcast-preview__channels">
            {{ t('notification.broadcast.previewChannels', { channels: channelsLabel }) }}
          </p>
        </div>
      </el-card>

      <el-button
        type="primary"
        :loading="sending"
        :disabled="!canSend"
        @click="send"
      >
        {{ t('notification.broadcast.send') }}
      </el-button>
    </template>
  </AppPage>
</template>

<style scoped>
  /* Element Plus's el-card has no `title` prop (that was the Ui API); the built-in header only
     renders from the #header slot. Without the slot Compose/Preview lost their labels entirely. */
  .card-title {
    font-size: var(--font-size-mini, 14px);
    font-weight: var(--font-weight-primary, 600);
    line-height: var(--line-height-lg, 24px);
  }

  /* UiEmpty draws a small info glyph, not the library's 160px illustration. */
  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-empty__image) {
    width: 24px;
    height: 24px;
  }

  /* The two cards and the send button are siblings in the page body, which stacks them with no gap:
     the cards touched and the button sat on the Preview card's bottom edge. Same spacing as the
     AI-Ops sections. */
  .broadcast-card {
    margin-bottom: 1.5rem;
  }

  .broadcast-preview {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .broadcast-preview__audience {
    color: var(--el-text-color-secondary);
    font-size: 0.85rem;
  }

  .broadcast-preview__title {
    font-weight: 600;
  }

  .broadcast-preview__channels {
    color: var(--el-text-color-secondary);
    font-size: 0.85rem;
  }
</style>
