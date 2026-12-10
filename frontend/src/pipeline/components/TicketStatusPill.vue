<script setup lang="ts">
  import { computed } from 'vue'
  import { statusTone } from '@/pipeline/ticketDesk'
  import { useTicketLabels } from '@/relay/components/ticketShared'

  // A ticket's status as a small tinted pill. Not a UiTag: Ui's tag sets its text in
  // capitals, and statuses are words in sentence case, the way the run state pill draws them.
  // `category` is the Helpdesk category, the colour of a status this build has no name for.
  // `large` is the status at the head of a ticket, where it is also the control that changes it; the
  // default slot follows the label (the picker's caret).
  const props = defineProps<{ status: string; category?: string; large?: boolean }>()

  const { statusLabel } = useTicketLabels()
  const tone = computed(() => statusTone(props.status, props.category))
</script>

<template>
  <span
    class="ticket-status-pill"
    :class="{ 'ticket-status-pill--large': large }"
    :data-tone="tone"
  >
    {{ statusLabel(status) }}
    <slot />
  </span>
</template>

<style scoped>
  .ticket-status-pill {
    --pill-ink: var(--el-text-color-secondary);
    display: inline-flex;
    flex: none;
    align-items: center;
    max-width: 100%;
    padding: 0.125rem 0.55rem;
    border: 1px solid color-mix(in srgb, var(--pill-ink) 45%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--pill-ink) 12%, var(--el-bg-color));
    /* The ink pulled toward the text colour: a light ink (warning, success) on its own tint is too
       faint to read at this size in the light theme, and a dark one too dim in the dark theme. */
    color: color-mix(in srgb, var(--pill-ink) 65%, var(--el-text-color-primary));
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.35;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Filled rather than tinted: the one status on the page that is also a control. */
  .ticket-status-pill--large {
    gap: var(--spacing-xs-plus);
    padding: 0.3rem 0.75rem;
    border-color: color-mix(in srgb, var(--pill-ink) 60%, transparent);
    background: color-mix(in srgb, var(--pill-ink) 22%, var(--el-bg-color));
    font-size: 0.875rem;
  }

  .ticket-status-pill[data-tone='accepted'] {
    --pill-ink: var(--wb-ticket-accepted);
  }

  .ticket-status-pill[data-tone='progress'] {
    --pill-ink: var(--el-color-primary);
  }

  .ticket-status-pill[data-tone='review'] {
    --pill-ink: var(--el-color-warning);
  }

  .ticket-status-pill[data-tone='done'] {
    --pill-ink: var(--el-color-success);
  }

  .ticket-status-pill[data-tone='cancelled'] {
    --pill-ink: var(--el-color-danger);
  }
</style>
