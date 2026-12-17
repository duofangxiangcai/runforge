<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useI18n } from '@/i18n/composable'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import type { RunListRow } from '@/workflow/contract'
  import { intervalLabel } from '@/workflow/runStatus'
  import { stationLabel } from '@/workflow/stationDisplay'
  import { computed } from 'vue'

  // One run as a card: what it is, where it stands on the line and what it waits for. The whole
  // card is the link to the run's page.
  const props = defineProps<{ run: RunListRow; rail: string[] }>()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const here = computed(() => stationLabel(props.run.station, t))
  const heldFor = computed(() => intervalLabel(props.run.heldFor, t, 'runViews.intervalShort'))
  const ended = computed(() => props.run.state !== 'active' && props.run.state !== 'held')
  // A workflow named after the repository says nothing twice.
  const workflow = computed(() => {
    const name = props.run.workflowName
    return name && !props.run.repo.endsWith(`/${name}`) ? name : ''
  })
</script>

<template>
  <RouterLink
    class="run-card"
    :to="runPageLocation(run.runId)"
    :data-test="`run-${run.runId}`"
  >
    <span class="run-card__main">
      <span class="run-card__title">
        <span class="run-card__ticket">{{ run.ticketRef }}</span>
        <RunStatusTag :row="run" />
      </span>
      <span class="run-card__meta">
        <span>{{ run.repo }}</span>
        <span v-if="workflow">· {{ workflow }}</span>
        <span v-if="heldFor">· {{ t('runViews.card.heldFor', { n: heldFor }) }}</span>
      </span>
    </span>

    <span class="run-card__where">
      <span class="run-card__here">{{ here }}</span>
      <span
        v-if="rail.length > 0"
        class="run-card__rail"
        aria-hidden="true"
      >
        <span
          v-for="id in rail"
          :key="id"
          class="run-card__dot"
          :class="{
            'is-current': id === run.station,
            'is-end': id === run.station && ended,
          }"
          :title="stationLabel(id, t)"
        />
      </span>
    </span>

    <span class="run-card__side">
      <span
        v-if="run.openAlerts > 0"
        class="run-card__alerts"
        :title="t('runViews.col.alerts')"
      >
        <AppIcon name="WarningFilled" />
        {{ run.openAlerts }}
      </span>
      <span class="run-card__created">{{ dateTime(run.createdAt) }}</span>
      <AppIcon
        class="run-card__go"
        name="ArrowRight"
      />
    </span>
  </RouterLink>
</template>

<style scoped>
  .run-card {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) auto;
    align-items: center;
    gap: 18px;
    padding: 14px 16px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-md, 16px);
    background: var(--el-bg-color-overlay);
    color: inherit;
    text-decoration: none;
    transition:
      transform 0.18s ease,
      box-shadow 0.18s ease,
      border-color 0.18s ease;
  }

  .run-card:hover {
    transform: translateY(-1px);
    border-color: color-mix(in srgb, var(--el-color-primary) 40%, var(--el-border-color-lighter));
    box-shadow: var(--wb-shadow-card);
  }

  .run-card:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .run-card__main {
    display: grid;
    gap: 4px;
    min-width: 0;
  }

  .run-card__title {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .run-card__ticket {
    overflow: hidden;
    font-size: 14px;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .run-card__meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .run-card__where {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .run-card__here {
    flex: 0 0 auto;
    font-size: 13px;
    font-weight: 600;
  }

  /* Where the run stands on the line: every station a dot, the run's own station filled and ringed.
     The dots before it are not marked as passed — the list carries no trail, only the position. */
  .run-card__rail {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }

  .run-card__dot {
    flex: 0 0 auto;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--el-border-color);
  }

  .run-card__dot.is-current {
    width: 11px;
    height: 11px;
    background: var(--el-color-primary);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--el-color-primary) 22%, transparent);
  }

  /* An ended run stands at its last station: marked, but not as if it were still working. */
  .run-card__dot.is-end {
    width: 9px;
    height: 9px;
    background: var(--el-text-color-secondary);
    box-shadow: none;
  }

  .run-card__side {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    white-space: nowrap;
  }

  .run-card__alerts {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: var(--radius-pill, 999px);
    background: color-mix(in srgb, var(--el-color-danger) 12%, transparent);
    color: var(--el-color-danger);
    font-weight: 600;
  }

  .run-card__go {
    color: var(--el-text-color-disabled);
    transition:
      transform 0.18s ease,
      color 0.18s ease;
  }

  .run-card:hover .run-card__go {
    color: var(--el-color-primary);
    transform: translateX(2px);
  }

  @media (max-width: 900px) {
    .run-card {
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
    }
  }
</style>
