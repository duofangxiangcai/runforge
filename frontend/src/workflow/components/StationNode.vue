<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { useI18n } from '@/i18n/composable'
  import { computed } from 'vue'
  import { stationLabel, type StationNodeData } from '@/workflow/stationDisplay'

  // One station of the flow: what it is called, how many runs work at it and how many wait there.
  // A button, so the whole card is the target that filters the run list below. The words "running"
  // and "held" live in the legend above the flow; a card carries the two numbers only.
  const props = defineProps<{ node: StationNodeData; selected: boolean }>()
  const emit = defineEmits<{ select: [id: string] }>()
  const { t } = useI18n()

  const label = computed(() => stationLabel(props.node.id, t))
  const idle = computed(() => props.node.active + props.node.held === 0)
  const title = computed(() =>
    [
      `${t('runViews.flow.active')}: ${props.node.active}`,
      `${t('runViews.flow.held')}: ${props.node.held}`,
      props.node.oldestHold
        ? `${t('runViews.flow.oldest')}: ${new Date(props.node.oldestHold).toLocaleString()}`
        : '',
    ]
      .filter(Boolean)
      .join(' · '),
  )
</script>

<template>
  <button
    type="button"
    class="station-node"
    :class="{
      'is-selected': selected,
      'is-idle': idle,
      'is-held': node.held > 0,
      'is-unseen': node.unseen,
    }"
    :aria-pressed="selected"
    :title="title"
    :data-test="`station-${node.id}`"
    @click="emit('select', node.id)"
  >
    <span class="station-node__icon">
      <AppIcon :name="node.icon" />
    </span>
    <span class="station-node__name">{{ label }}</span>
    <span class="station-node__counts">
      <strong class="station-node__active">{{ node.active }}</strong>
      <span
        v-if="node.held > 0"
        class="station-node__held"
      >
        {{ node.held }}
      </span>
    </span>
  </button>
</template>

<style scoped>
  .station-node {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: 108px;
    padding: 12px 8px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-lg, 22px);
    background: var(--el-bg-color-overlay);
    box-shadow: var(--wb-shadow-card);
    color: inherit;
    font: inherit;
    text-align: center;
    cursor: pointer;
    transition:
      transform 0.18s ease,
      box-shadow 0.18s ease,
      border-color 0.18s ease,
      background-color 0.18s ease;
  }

  .station-node:hover {
    transform: translateY(-2px);
    box-shadow: var(--wb-shadow-raised);
  }

  .station-node:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .station-node.is-selected {
    border-color: var(--el-color-primary);
    background: color-mix(in srgb, var(--el-color-primary) 7%, var(--el-bg-color-overlay));
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--el-color-primary) 22%, transparent),
      var(--wb-shadow-card);
  }

  /* Nothing works here right now: the card stays, quieter, so a busy station reads at a glance. */
  .station-node.is-idle {
    color: var(--el-text-color-secondary);
    box-shadow: none;
  }

  .station-node.is-idle .station-node__icon {
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
  }

  .station-node.is-idle .station-node__active {
    color: var(--el-text-color-disabled);
  }

  /* The line names this station but no run stands on it right now. */
  .station-node.is-unseen {
    border-style: dashed;
    box-shadow: none;
    opacity: 0.6;
  }

  .station-node__icon {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: var(--radius-sm, 10px);
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    color: var(--el-color-primary);
    font-size: 19px;
  }

  .station-node.is-held .station-node__icon {
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
    color: var(--el-color-warning);
  }

  .station-node__name {
    display: -webkit-box;
    overflow: hidden;
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.25;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }

  /* The counts sit at the foot of the card, so a row of cards lines them up. */
  .station-node__counts {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: auto;
  }

  .station-node__active {
    font-size: 21px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
    line-height: 1.1;
  }

  .station-node__held {
    padding: 1px 7px;
    border-radius: var(--radius-pill, 999px);
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
    color: var(--el-color-warning);
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
</style>
