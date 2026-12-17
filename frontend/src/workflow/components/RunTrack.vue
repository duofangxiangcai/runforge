<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { useI18n } from '@/i18n/composable'
  import { stationLabel } from '@/workflow/stationDisplay'
  import type { RunTone, RunTrackNode } from '@/workflow/runJourney'

  // The run's line as a single horizontal track: what it passed, where it stands now and what it
  // has not reached yet. The current station takes the run's tone (working, held, done, ...).
  defineProps<{ nodes: RunTrackNode[]; tone: RunTone }>()
  const { t } = useI18n()
</script>

<template>
  <ol
    class="run-track"
    :class="`is-tone-${tone}`"
    data-test="run-track"
  >
    <li
      v-for="(node, i) in nodes"
      :key="node.id"
      class="run-track__node"
      :class="[`is-${node.state}`, { 'is-offline': node.offLine }]"
      :data-test="`track-${node.id}`"
      :aria-current="node.state === 'current' ? 'step' : undefined"
    >
      <span class="run-track__card">
        <span class="run-track__icon">
          <AppIcon :name="node.state === 'past' ? 'Check' : node.icon" />
        </span>
        <span class="run-track__body">
          <span class="run-track__name">{{ stationLabel(node.id, t) }}</span>
          <span class="run-track__meta">
            <template v-if="node.state === 'current'">
              {{ t('runViews.run.track.current') }}
            </template>
            <template v-else-if="node.visits > 1">
              {{ t('runViews.run.track.times', { n: node.visits }) }}
            </template>
            <template v-else-if="node.state === 'past'">
              {{ t('runViews.run.track.past') }}
            </template>
            <template v-else>
              {{ t('runViews.run.track.future') }}
            </template>
          </span>
        </span>
      </span>
      <span
        v-if="i < nodes.length - 1"
        class="run-track__arrow"
        aria-hidden="true"
      >
        <AppIcon name="ArrowRight" />
      </span>
    </li>
  </ol>
</template>

<style scoped>
  .run-track {
    --run-track-tone: var(--el-color-primary);
    display: flex;
    align-items: stretch;
    gap: 0;
    margin: 0;
    padding: 2px 0 6px;
    overflow-x: auto;
    list-style: none;
  }

  .run-track.is-tone-warning {
    --run-track-tone: var(--el-color-warning);
  }

  .run-track.is-tone-success {
    --run-track-tone: var(--el-color-success);
  }

  .run-track.is-tone-danger {
    --run-track-tone: var(--el-color-danger);
  }

  .run-track.is-tone-muted {
    --run-track-tone: var(--el-text-color-secondary);
  }

  .run-track__node {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
  }

  .run-track__card {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 132px;
    padding: 10px 14px 10px 10px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-md, 16px);
    background: var(--el-bg-color-overlay);
  }

  .run-track__icon {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: var(--radius-sm, 10px);
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 17px;
  }

  .run-track__body {
    display: grid;
    gap: 1px;
    min-width: 0;
  }

  .run-track__name {
    font-size: 13px;
    font-weight: 650;
    line-height: 1.25;
    white-space: nowrap;
  }

  .run-track__meta {
    color: var(--el-text-color-secondary);
    font-size: 11px;
    white-space: nowrap;
  }

  /* Passed: a quiet check, so the eye goes to the current station. */
  .run-track__node.is-past .run-track__icon {
    background: color-mix(in srgb, var(--el-color-success) 12%, transparent);
    color: var(--el-color-success);
  }

  /* Not reached yet: dashed and muted, the shape of the rest of the line. */
  .run-track__node.is-future .run-track__card {
    border-style: dashed;
    box-shadow: none;
    opacity: 0.62;
  }

  .run-track__node.is-future .run-track__name {
    color: var(--el-text-color-secondary);
  }

  /* Where the run stands now: filled with its state colour and ringed. */
  .run-track__node.is-current .run-track__card {
    border-color: var(--run-track-tone);
    background: color-mix(in srgb, var(--run-track-tone) 8%, var(--el-bg-color-overlay));
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--run-track-tone) 22%, transparent);
  }

  .run-track__node.is-current .run-track__icon {
    background: color-mix(in srgb, var(--run-track-tone) 16%, transparent);
    color: var(--run-track-tone);
  }

  .run-track__node.is-current .run-track__meta {
    color: var(--run-track-tone);
    font-weight: 650;
  }

  .run-track__node.is-offline.is-current .run-track__card {
    border-style: dashed;
  }

  .run-track__arrow {
    display: inline-flex;
    padding: 0 6px;
    color: var(--el-text-color-disabled);
    font-size: 14px;
  }
</style>
