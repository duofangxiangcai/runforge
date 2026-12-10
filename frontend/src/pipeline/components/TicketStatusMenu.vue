<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import TicketStatusPill from '@/pipeline/components/TicketStatusPill.vue'
  import { useTicketLabels } from '@/relay/components/ticketShared'
  import type { RelayStatusOption } from '@/relay/contract'

  // The ticket's status as a coloured pill at the head of the ticket, and the picker that changes it:
  // a click opens the source's statuses, each in its own colour. Picking the status the ticket
  // already holds changes nothing.
  const props = defineProps<{
    status: string
    // The source's vocabulary; the ticket's own status is offered even when it never listed it.
    options: RelayStatusOption[]
    saving: boolean
  }>()

  // `open`: the picker opened, so the page can read the ticket again; the status shown may be stale.
  const emit = defineEmits<{ change: [status: string]; open: [] }>()

  const { t } = useI18n()
  const { statusLabel } = useTicketLabels()

  const choices = computed(() =>
    props.options.some((o) => o.name === props.status)
      ? props.options
      : [{ name: props.status, category: '' }, ...props.options],
  )
  const category = computed(() => choices.value.find((o) => o.name === props.status)?.category)

  function pick(command: unknown) {
    const next = String(command)
    if (next !== props.status) emit('change', next)
  }
</script>

<template>
  <el-dropdown
    trigger="click"
    placement="bottom-end"
    :disabled="saving"
    @command="pick"
    @visible-change="(visible: boolean) => visible && emit('open')"
  >
    <button
      type="button"
      class="status-menu"
      :aria-label="t('pipelineTickets.statusMenu', { status: statusLabel(status) })"
      :title="t('pipelineTickets.statusMenu', { status: statusLabel(status) })"
      data-test="desk-status"
    >
      <TicketStatusPill
        :status="status"
        :category="category"
        large
      >
        <AppIcon
          :name="saving ? 'spinner' : 'chevron-down'"
          :spin="saving"
          class="status-menu__caret"
        />
      </TicketStatusPill>
    </button>
    <template #dropdown>
      <el-dropdown-item
        v-for="o in choices"
        :key="o.name"
        :command="o.name"
        :data-test="`desk-status-${o.name}`"
      >
        <TicketStatusPill
          :status="o.name"
          :category="o.category"
        />
      </el-dropdown-item>
    </template>
  </el-dropdown>
</template>

<style scoped>
  .status-menu {
    display: inline-flex;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: none;
    cursor: pointer;
  }

  .status-menu:disabled {
    cursor: progress;
  }

  .status-menu:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .status-menu__caret {
    font-size: 0.75rem;
  }
</style>
