<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { useI18n } from '@/i18n/composable'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useNotificationsStore } from '@/stores/notifications'
  import { relativeTime } from '@/notification/relativeTime'
  import type { Notification, NotificationSeverity } from '@/notification/contract'

  // The rows shared by the bell's panel and the full history page. `items` is a prop rather than a
  // read of the store directly, because the history page's own list (including archived/snoozed
  // items with filters the store's single `items` array does not carry) is not the same set the bell
  // shows. The row actions below still go through the shared store: id-based, so they work
  // identically no matter which list the row came from, and they keep the bell's badge in sync with
  // an action taken from the history page.
  const props = defineProps<{ items: Notification[] }>()
  // `changed` fires after every row action that reached the server, with no payload — the same
  // "something changed, go refetch" shape the SSE stream itself uses. The bell's panel does not need
  // it (its `items` is the store's own reactive array, already patched in place); the history page
  // does, because its list can include archived/snoozed rows the store's array never carries.
  const emit = defineEmits<{ open: [item: Notification]; changed: [] }>()

  const { t, locale } = useI18n()
  const { dateTime } = useTimeFormat()
  const store = useNotificationsStore()

  function when(iso: string): string {
    return `${relativeTime(iso, String(locale))} · ${dateTime(iso)}`
  }

  const SEVERITY_ICON: Record<Exclude<NotificationSeverity, null>, string> = {
    info: 'info-circle',
    warning: 'exclamation-triangle',
    critical: 'exclamation-circle',
  }
  const SEVERITY_COLOR: Record<Exclude<NotificationSeverity, null>, string> = {
    info: 'var(--el-color-info)',
    warning: 'var(--el-color-warning)',
    critical: 'var(--el-color-danger)',
  }

  // Presets rather than a free date picker — a snooze picker earns its own component the day one of
  // these stops being enough, and nothing in this task asked for that yet.
  type SnoozePreset = 'oneHour' | 'tomorrow' | 'nextWeek'

  function snoozeUntil(preset: SnoozePreset): string {
    const now = new Date()
    if (preset === 'oneHour') return new Date(now.getTime() + 60 * 60 * 1000).toISOString()
    if (preset === 'tomorrow') {
      const d = new Date(now)
      d.setDate(d.getDate() + 1)
      d.setHours(9, 0, 0, 0)
      return d.toISOString()
    }
    const d = new Date(now)
    d.setDate(d.getDate() + 7)
    return d.toISOString()
  }

  async function onSnooze(item: Notification, preset: SnoozePreset) {
    await store.snooze(item.id, snoozeUntil(preset))
    emit('changed')
  }

  async function onUnsnooze(item: Notification) {
    await store.unsnooze(item.id)
    emit('changed')
  }

  async function onArchive(item: Notification) {
    await store.archive(item.id)
    emit('changed')
  }

  async function onUnarchive(item: Notification) {
    await store.unarchive(item.id)
    emit('changed')
  }

  async function onToggleRead(item: Notification) {
    if (item.read) await store.markUnread(item.id)
    else await store.markRead(item.id)
    emit('changed')
  }

  // The row is focusable; key presses on its own action buttons must keep their native behaviour.
  function onRowKeydown(item: Notification, event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ' ') return
    if ((event.target as HTMLElement).closest('button, a, input, select, textarea')) return
    event.preventDefault()
    emit('open', item)
  }
</script>

<template>
  <el-empty
    v-if="props.items.length === 0"
    :description="t('notification.list.empty')"
  />
  <ul
    v-else
    class="notification-list"
  >
    <li
      v-for="item in props.items"
      :key="item.id"
      class="notification-list__row"
      :class="{ 'is-unread': !item.read }"
      role="button"
      tabindex="0"
      :aria-label="item.title"
      @click="emit('open', item)"
      @keydown="onRowKeydown(item, $event)"
    >
      <AppIcon
        v-if="item.severity"
        class="notification-list__severity"
        :name="SEVERITY_ICON[item.severity]"
        :color="SEVERITY_COLOR[item.severity]"
      />
      <div class="notification-list__body">
        <div class="notification-list__title">{{ item.title }}</div>
        <div class="notification-list__summary">{{ item.summary }}</div>
        <div class="notification-list__meta">
          <span>{{ when(item.createdAt) }}</span>
          <el-tag
            v-for="tag in item.tags"
            :key="tag"
            size="small"
          >
            {{ tag }}
          </el-tag>
        </div>
      </div>

      <div
        class="notification-list__actions"
        @click.stop
      >
        <template v-if="item.archived">
          <el-button
            size="small"
            icon="undo"
            :aria-label="t('notification.list.unarchive')"
            @click="onUnarchive(item)"
          />
        </template>
        <template v-else-if="item.snoozedUntil">
          <el-button
            size="small"
            icon="bell"
            :aria-label="t('notification.list.unsnooze')"
            @click="onUnsnooze(item)"
          />
        </template>
        <template v-else>
          <el-button
            size="small"
            :icon="item.read ? 'envelope' : 'envelope-open'"
            :aria-label="
              item.read ? t('notification.list.markUnread') : t('notification.list.markRead')
            "
            @click="onToggleRead(item)"
          />
          <el-button
            size="small"
            icon="archive"
            :aria-label="t('notification.list.archive')"
            @click="onArchive(item)"
          />
          <el-dropdown @command="(preset) => onSnooze(item, preset as SnoozePreset)">
            <el-button
              size="small"
              icon="snooze"
              :aria-label="t('notification.list.snooze')"
            />
            <template #dropdown>
              <el-dropdown-item command="oneHour">
                {{ t('notification.list.snoozeOneHour') }}
              </el-dropdown-item>
              <el-dropdown-item command="tomorrow">
                {{ t('notification.list.snoozeTomorrow') }}
              </el-dropdown-item>
              <el-dropdown-item command="nextWeek">
                {{ t('notification.list.snoozeNextWeek') }}
              </el-dropdown-item>
            </template>
          </el-dropdown>
        </template>
      </div>
    </li>
  </ul>
</template>

<style scoped>
  .notification-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .notification-list__row {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    padding: 0.6rem 0.75rem;
    border-bottom: 1px solid var(--el-border-color-lighter, #ebeef5);
    cursor: pointer;
  }

  .notification-list__row:hover {
    background: var(--el-fill-color-light, #f5f7fa);
  }

  .notification-list__row:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  .notification-list__row.is-unread .notification-list__title {
    font-weight: 700;
  }

  .notification-list__severity {
    margin-top: 0.2rem;
    flex: 0 0 auto;
  }

  .notification-list__body {
    flex: 1 1 auto;
    min-width: 0;
  }

  .notification-list__title {
    font-size: 0.92rem;
  }

  .notification-list__summary {
    font-size: 0.85rem;
    color: var(--el-text-color-secondary, #909399);
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
  }

  .notification-list__meta {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-top: 0.2rem;
    font-size: 0.75rem;
    color: var(--el-text-color-placeholder, #a8abb2);
  }

  .notification-list__actions {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex: 0 0 auto;
  }
</style>
