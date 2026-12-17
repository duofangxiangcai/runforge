<script setup lang="ts">
  import { useI18n } from '@/i18n/composable'
  import { computed } from 'vue'
  import StationNode from '@/workflow/components/StationNode.vue'
  import { type FlowRow } from '@/workflow/stationDisplay'

  // The lines as a picture: one row per workflow, a card per station, an arrow between the stations
  // a run walks through, and the stations no run walks onward from (the line's abort terminals) in a
  // row of their own. Picking a card filters the run list; picking it again clears the filter.
  const props = defineProps<{ rows: FlowRow[]; selected: string | null }>()
  const emit = defineEmits<{ select: [id: string | null] }>()
  const { t } = useI18n()

  const rows = computed(() =>
    props.rows.map((row) => ({
      ...row,
      line: row.nodes.filter((n) => !n.offLine),
      offLine: row.nodes.filter((n) => n.offLine),
    })),
  )

  function toggle(id: string) {
    emit('select', props.selected === id ? null : id)
  }
</script>

<template>
  <div class="station-flow">
    <div
      v-for="row in rows"
      :key="row.key"
      class="station-flow__row"
    >
      <span class="station-flow__title">{{ row.title }}</span>

      <div
        class="station-flow__track"
        role="list"
      >
        <template
          v-for="(node, index) in row.line"
          :key="node.id"
        >
          <StationNode
            :node="node"
            :selected="selected === node.id"
            @select="toggle"
          />
          <span
            v-if="index < row.line.length - 1"
            class="station-flow__link"
            aria-hidden="true"
          />
        </template>
      </div>

      <span
        v-if="!row.defined"
        class="station-flow__note"
      >
        {{ t('runViews.flow.undefinedLine') }}
      </span>
      <span
        v-else-if="row.custom"
        class="station-flow__note"
      >
        {{ t('runViews.flow.customLine') }}
      </span>

      <div
        v-if="row.offLine.length > 0"
        class="station-flow__off"
      >
        <span class="station-flow__off-label">{{ t('runViews.flow.offLine') }}</span>
        <div
          class="station-flow__track"
          role="list"
        >
          <StationNode
            v-for="node in row.offLine"
            :key="node.id"
            :node="node"
            :selected="selected === node.id"
            @select="toggle"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
  .station-flow {
    display: grid;
    gap: 18px;
    min-width: 0;
  }

  .station-flow__row {
    display: grid;
    gap: 8px;
    min-width: 0;
  }

  .station-flow__row + .station-flow__row {
    padding-top: 18px;
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .station-flow__title {
    justify-self: start;
    padding: 2px 10px;
    border-radius: var(--radius-pill, 999px);
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-weight: 600;
  }

  .station-flow__track {
    display: flex;
    align-items: stretch;
    overflow-x: auto;
    padding: 4px 2px 10px;
  }

  /* The arrow from one station to the next: a hairline with a chevron at its head. */
  .station-flow__link {
    position: relative;
    flex: 0 0 22px;
    align-self: center;
    height: 2px;
    background: var(--el-border-color);
  }

  .station-flow__link::after {
    content: '';
    position: absolute;
    top: 50%;
    right: 0;
    width: 7px;
    height: 7px;
    border-top: 2px solid var(--el-border-color);
    border-right: 2px solid var(--el-border-color);
    transform: translateY(-50%) rotate(45deg);
  }

  .station-flow__off {
    display: grid;
    gap: 6px;
  }

  .station-flow__off-label {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .station-flow__note {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .station-flow__off .station-flow__track {
    gap: 10px;
  }
</style>
