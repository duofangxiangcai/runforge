<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import TicketRepoPicker from '@/pipeline/components/TicketRepoPicker.vue'
  import {
    isCompleteTarget,
    linesOf,
    modeOf,
    projectChoices,
    withLine,
    withMode,
    withProject,
    type TargetMode,
    type TicketTarget,
  } from '@/pipeline/ticketTarget'
  import type { TicketSource } from '@/relay/contract'
  import { useRelayStore } from '@/stores/relay'
  import { detach } from '@/utils/asyncGuard'

  // Where a ticket's work lands (design record 2026-11-04, §5.1): a repository, or a workbench
  // project with one of its version lines, never both. While no workbench project takes tickets on
  // this deployment, or the ticket's source cannot carry one (Jira without JIRA_FIELD_PROJECT), and
  // the ticket names none, this is the repository picker and nothing else.
  //
  // A saved ticket (`draft` off) hears only of a pick the server takes, as one change carrying all
  // three fields: a project with several lines waits here until its line is picked. A form being
  // written (`draft` on) hears of every change, so it knows what it would submit.
  const props = withDefaults(
    defineProps<{
      target: TicketTarget
      // The ticket's source: projects are offered only where its tickets can carry one.
      source: TicketSource
      label: string
      placeholder: string
      loading?: boolean
      draft?: boolean
      testId?: string
    }>(),
    { loading: false, draft: false, testId: 'desk-target' },
  )

  const emit = defineEmits<{ change: [target: TicketTarget] }>()

  const store = useRelayStore()
  const { t } = useI18n()
  detach(store.loadTicketProjects())

  // What the picker shows: the ticket's target, or the pick in progress.
  const shown = ref<TicketTarget>({ ...props.target })
  const mode = ref<TargetMode>(modeOf(props.target))
  watch(
    () => props.target,
    (next) => {
      shown.value = { ...next }
      if (next.repo !== '' || next.project !== '') mode.value = modeOf(next)
    },
  )

  const projects = computed(() => store.projectsFor(props.source))
  const offersProjects = computed(() => projects.value.length > 0 || props.target.project !== '')

  const modeOptions = computed(() => [
    { label: t('pipelineTickets.target.modeRepo'), value: 'repo' },
    { label: t('pipelineTickets.target.modeProject'), value: 'project' },
  ])
  const projectOptions = computed(() => projectChoices(projects.value, shown.value.project))
  const lineOptions = computed(() =>
    linesOf(projects.value, shown.value.project).map((l) => ({
      label: l.label && l.label !== l.line ? `${l.label} (${l.line})` : l.line,
      value: l.line,
    })),
  )

  function report(next: TicketTarget) {
    shown.value = next
    if (props.draft || isCompleteTarget(next, projects.value)) emit('change', next)
  }

  function setMode(value: unknown) {
    if (value !== 'repo' && value !== 'project') return
    mode.value = value
    const cleared = withMode(shown.value, value)
    if (cleared === shown.value) return
    shown.value = cleared
    // A saved ticket keeps its target until something is picked in the new mode.
    if (props.draft) emit('change', cleared)
  }

  // A cleared select holds `undefined`, which is no value.
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  const pickRepo = (value: string) => report({ repo: value, project: '', line: '' })
  const pickProject = (value: unknown) =>
    report(withProject(shown.value, text(value), projects.value))
  const pickLine = (value: unknown) => report(withLine(shown.value, text(value)))
</script>

<template>
  <div class="ticket-target">
    <el-radio-group
      v-if="offersProjects"
      :model-value="mode"
      :aria-label="t('pipelineTickets.target.modeLabel')"
      :data-test="`${testId}-mode`"
      @update:model-value="setMode"
    >
      <el-radio-button
        v-for="opt in modeOptions"
        :key="opt.value"
        :value="opt.value"
      >
        {{ opt.label }}
      </el-radio-button>
    </el-radio-group>
    <TicketRepoPicker
      v-if="mode === 'repo'"
      :model-value="shown.repo"
      :label="label"
      :placeholder="placeholder"
      :loading="loading"
      :test-id="testId === 'desk-target' ? 'desk-repo' : `${testId}-repo`"
      @update:model-value="pickRepo"
    />
    <template v-else>
      <el-select
        :model-value="shown.project"
        :clearable="false"
        :loading="loading"
        :placeholder="t('pipelineTickets.target.projectPlaceholder')"
        :aria-label="t('pipelineTickets.target.projectLabel')"
        :data-test="`${testId}-project`"
        @update:model-value="pickProject"
      >
        <el-option
          v-for="opt in projectOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <el-select
        v-if="lineOptions.length > 1"
        :model-value="shown.line"
        :clearable="false"
        :filterable="false"
        :loading="loading"
        :placeholder="t('pipelineTickets.target.linePlaceholder')"
        :aria-label="t('pipelineTickets.target.lineLabel')"
        :data-test="`${testId}-line`"
        @update:model-value="pickLine"
      >
        <el-option
          v-for="opt in lineOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <p class="ticket-target__note">{{ t('pipelineTickets.target.projectHint') }}</p>
    </template>
  </div>
</template>

<style scoped>
  .ticket-target {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .ticket-target :deep(.el-select) {
    width: 100%;
  }

  .ticket-target__note {
    margin: 0;
    color: var(--el-text-color-placeholder);
    font-size: var(--font-size-micro);
  }
</style>
