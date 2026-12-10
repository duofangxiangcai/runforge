<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import ActionDialog from '@/workflow/components/ActionDialog.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import type { ActionRequest, RunListRow, WorkflowsView } from '@/workflow/contract'
  import { fetchWorkflows } from '@/workflow/runViewsApi'

  // Where the ticket is in the pipeline: one line per run it has had, the newest first, each a link
  // to the run's own page, with its workflow, station and status. With `ticket`, a run can be started
  // for it (`start` through POST /api/actions; the workflow's start admit decides).
  const props = defineProps<{
    runs: RunListRow[]
    loading: boolean
    error: string | null
    ticket?: string
  }>()

  const emit = defineEmits<{ retry: [] }>()

  const { t } = useI18n()

  const startOpen = ref(false)
  const workflows = ref<WorkflowsView['workflows']>([])
  const start = ref({ workflow: '', repo: '' })
  const workflowOptions = computed(() =>
    workflows.value
      .filter((w) => w.active !== null)
      .map((w) => ({ label: `${w.name}@${w.active}`, value: w.name })),
  )
  async function openStart() {
    workflows.value = (await fetchWorkflows().catch(() => null))?.workflows ?? []
    start.value = {
      workflow: workflowOptions.value[0]?.value ?? '',
      repo: props.runs[0]?.repo ?? '',
    }
    startOpen.value = true
  }
  const startRequest = (): Omit<ActionRequest, 'reason'> => ({
    action: 'start',
    target: {
      start: {
        workflow: start.value.workflow,
        repo: start.value.repo.trim(),
        ticket: props.ticket,
      },
    },
  })
</script>

<template>
  <section
    class="desk-runs"
    :aria-label="t('pipelineTickets.runs.title')"
    data-test="desk-runs"
  >
    <p
      v-if="loading && runs.length === 0"
      class="desk-runs__note"
    >
      {{ t('pipelineTickets.runs.loading') }}
    </p>
    <p
      v-else-if="error"
      class="desk-runs__note desk-runs__note--error"
      data-test="desk-runs-error"
    >
      <AppIcon name="exclamation-triangle" />
      {{ t('pipelineTickets.runs.failed', { reason: error }) }}
      <el-button
        link
        type="primary"
        @click="emit('retry')"
      >
        {{ t('common.retry') }}
      </el-button>
    </p>
    <p
      v-else-if="runs.length === 0"
      class="desk-runs__note"
      data-test="desk-runs-none"
    >
      {{ t('pipelineTickets.runs.none') }}
    </p>
    <el-button
      v-if="ticket"
      link
      type="primary"
      data-test="desk-run-start"
      @click="openStart"
    >
      <AppIcon name="play" />
      {{ t('runActions.action.start') }}
    </el-button>
    <ol
      v-else
      class="desk-runs__list"
    >
      <li
        v-for="run in runs"
        :key="run.runId"
      >
        <RouterLink
          class="desk-runs__run"
          :to="runPageLocation(run.runId)"
          :data-test="`desk-run-${run.runId}`"
        >
          <span class="desk-runs__head">
            <span class="desk-runs__number">{{ run.workflowRef }}</span>
            <RunStatusTag :row="run" />
            <span class="desk-runs__where">{{ run.station }}</span>
            <AppIcon
              name="chevron-right"
              class="desk-runs__go"
            />
          </span>
        </RouterLink>
      </li>
    </ol>
    <ActionDialog
      v-model="startOpen"
      :request="startRequest"
      :title="t('runActions.start.title', { ticket: ticket ?? '' })"
      @done="emit('retry')"
    >
      <el-form-item
        :label="t('runActions.field.workflow')"
        required
      >
        <el-select
          v-model="start.workflow"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in workflowOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item
        :label="t('runActions.field.repo')"
        required
      >
        <el-input
          v-model="start.repo"
          data-test="start-repo"
        />
      </el-form-item>
    </ActionDialog>
  </section>
</template>

<style scoped>
  .desk-runs__note {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs-plus);
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.85rem;
  }

  .desk-runs__note--error {
    color: var(--el-color-danger);
  }

  .desk-runs__all {
    color: var(--el-color-primary);
  }

  .desk-runs__list {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  /* The whole run is the link, so the track below its title is clickable too. */
  .desk-runs__run {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs-plus);
    padding: var(--spacing-sm) var(--spacing-sm-large);
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-lg);
    background: var(--el-bg-color);
    color: inherit;
    text-decoration: none;
    transition:
      border-color 0.15s,
      background-color 0.15s;
  }

  .desk-runs__run:hover {
    border-color: var(--el-color-primary-light-5);
    background: var(--el-fill-color-lighter);
  }

  .desk-runs__run:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .desk-runs__head {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    min-width: 0;
  }

  .desk-runs__number {
    flex: none;
    font-size: 0.875rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .desk-runs__where {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--el-text-color-regular);
    font-size: 0.85rem;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .desk-runs__go {
    flex: none;
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }

  .desk-runs__run:hover .desk-runs__go {
    color: var(--el-color-primary);
  }

  @media (prefers-reduced-motion: reduce) {
    .desk-runs__run {
      transition: none;
    }
  }
</style>
