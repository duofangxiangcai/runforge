<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, reactive, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { refusalReason, useProjectsStore, type ProjectRepoClone } from '@/stores/projects'
  import {
    DEFAULT_HISTORY_DAYS,
    bytesOfMib,
    cloneInputOf,
    formatBytes,
    mibOf,
    researchRows,
    type ResearchRow,
  } from './projectClones'

  // How a workbench project's research repositories reach its agents (design record 2026-11-04,
  // §6.2 and §6.3), on the project page beside the repository set: each read repository's clone
  // strategy and its last measured size, the clone budget, and the storage each agent Pod is
  // limited to. The rules are the server's; a refusal names the one it broke.
  const props = defineProps<{ projectId: number; isAdmin: boolean }>()

  const { t } = useI18n()
  const store = useProjectsStore()
  // Only this project's set: while its read runs, the store still holds the project shown before.
  const view = computed(() =>
    store.repositorySet?.set.projectId === props.projectId ? store.repositorySet : null,
  )
  const rows = computed(() => (view.value ? researchRows(view.value) : []))

  function failed(key: string, e: unknown): void {
    ElMessage.error(`${t(key)}: ${refusalReason(e)}`)
  }

  // --- the budget --------------------------------------------------------------------------------

  const budgetMib = ref<number | undefined>(undefined)
  watch(
    () => view.value?.set.settings.cloneBudgetBytes ?? null,
    (bytes) => (budgetMib.value = mibOf(bytes) ?? undefined),
    { immediate: true },
  )
  const budgetText = computed(() => {
    const bytes = view.value?.set.settings.cloneBudgetBytes ?? null
    return bytes === null ? t('projects.clones.noBudget') : formatBytes(bytes)
  })

  async function saveBudget(): Promise<void> {
    const mib = budgetMib.value
    try {
      await store.writeSettings(props.projectId, {
        cloneBudgetBytes: mib === undefined || mib === null || mib <= 0 ? null : bytesOfMib(mib),
      })
      ElMessage.success(t('projects.clones.budgetSaved'))
    } catch (e) {
      failed('projects.clones.budgetFailed', e)
    }
  }

  // --- one repository's clone --------------------------------------------------------------------

  const strategyLabel = (s: ProjectRepoClone['strategy']): string =>
    t(
      s === 'partial'
        ? 'projects.clones.strategyPartial'
        : s === 'full'
          ? 'projects.clones.strategyFull'
          : 'projects.clones.strategyShallow',
    )
  const strategyOptions = computed(() =>
    (['shallow', 'partial', 'full'] as const).map((s) => ({ label: strategyLabel(s), value: s })),
  )
  const strategyHint = (s: ProjectRepoClone['strategy']): string =>
    t(
      s === 'partial'
        ? 'projects.clones.partialHint'
        : s === 'full'
          ? 'projects.clones.fullHint'
          : 'projects.clones.shallowHint',
    )

  function detailOf(row: ResearchRow): string {
    if (row.clone.strategy !== 'partial') return ''
    return t('projects.clones.partialDetail', {
      paths: (row.clone.paths ?? []).join(', '),
      days: row.clone.historyDays ?? DEFAULT_HISTORY_DAYS,
    })
  }

  const cloneDialog = ref(false)
  const editing = ref<string | null>(null)
  const cloneForm = reactive<{
    strategy: ProjectRepoClone['strategy']
    pathsText: string
    historyDays: number | undefined
  }>({ strategy: 'shallow', pathsText: '', historyDays: undefined })

  function openClone(row: ResearchRow): void {
    editing.value = row.repo
    Object.assign(cloneForm, {
      strategy: row.clone.strategy,
      pathsText: (row.clone.paths ?? []).join('\n'),
      historyDays: row.clone.historyDays,
    })
    cloneDialog.value = true
  }

  async function saveClone(): Promise<boolean | undefined> {
    const repo = view.value?.repositories.find((r) => r.repo === editing.value)
    if (!repo) return false
    try {
      await store.writeRepository(props.projectId, {
        repo: repo.repo,
        role: 'read',
        note: repo.note,
        clone: cloneInputOf(cloneForm),
      })
      ElMessage.success(t('projects.clones.saved', { repo: repo.repo }))
    } catch (e) {
      failed('projects.clones.failed', e)
      return false
    }
  }
  // UiFormDialog's `:on-submit` takes the form values; this form reads its own state.
  const submitClone = () => saveClone()

  const columns = computed(() => [
    { prop: 'repo', label: t('projects.set.repository'), template: 'crepo' },
    { prop: 'clone', label: t('projects.clones.strategy'), template: 'cstrategy' },
    { prop: 'measured', label: t('projects.clones.measured'), template: 'cmeasured', width: 200 },
    ...(props.isAdmin ? [{ prop: 'actions', label: '', template: 'cactions', width: 70 }] : []),
  ])
</script>

<template>
  <section
    class="pclones"
    data-section="clones"
  >
    <h3 class="pclones__title">{{ t('projects.clones.title') }}</h3>
    <p class="pclones__muted">{{ t('projects.clones.hint') }}</p>

    <dl
      v-if="view"
      class="pclones__facts"
    >
      <dt>{{ t('projects.clones.budget') }}</dt>
      <dd>
        <template v-if="isAdmin">
          <el-input-number
            v-model="budgetMib"
            class="pclones__budget"
            :min="1"
            :placeholder="t('projects.clones.noBudget')"
            :disabled="store.setLoading"
            :aria-label="t('projects.clones.budgetMib')"
            data-test="clone-budget"
          />
          <span class="pclones__muted">{{ t('projects.clones.mib') }}</span>
          <el-button
            :disabled="store.setLoading"
            data-test="save-budget"
            @click="saveBudget"
          >
            {{ t('projects.clones.saveBudget') }}
          </el-button>
        </template>
        <span
          v-else
          data-test="clone-budget-value"
        >
          {{ budgetText }}
        </span>
        <span class="pclones__muted">{{ t('projects.clones.budgetHint') }}</span>
      </dd>

      <dt>{{ t('projects.clones.researchTotal') }}</dt>
      <dd data-test="clone-research-total">
        {{ formatBytes(view.researchBytes ?? 0) }}
        <span class="pclones__muted">{{ t('projects.clones.researchTotalHint') }}</span>
      </dd>

      <template v-if="view.limits">
        <dt>{{ t('projects.clones.podLimits') }}</dt>
        <dd data-test="clone-limits">
          {{
            t('projects.clones.podLimitsValue', {
              scratch: view.limits.scratchSizeLimit,
              disk: view.limits.ephemeralStorageLimit,
            })
          }}
        </dd>
      </template>
    </dl>

    <WorkTable
      :columns="columns"
      :data="rows"
      :loading="store.setLoading"
      row-key="repo"
      :show-filter-select="false"
      :show-pagination="false"
      :show-toolbar="false"
    >
      <template #empty>
        <el-empty
          :description="t('projects.clones.empty')"
          data-test="clones-empty"
        />
      </template>
      <template #crepo="{ row }">
        <code class="pclones__repo">{{ row.repo }}</code>
      </template>
      <template #cstrategy="{ row }">
        <span class="pclones__strategy">
          <el-tag
            size="small"
            type="info"
          >
            {{ strategyLabel(row.clone.strategy) }}
          </el-tag>
          <span
            v-if="row.clone.strategy === 'partial'"
            class="pclones__muted"
          >
            {{ detailOf(row) }}
          </span>
        </span>
      </template>
      <template #cmeasured="{ row }">
        <span data-test="clone-measured">
          <template v-if="row.measured">
            {{ formatBytes(row.measured.bytes) }}
            <span class="pclones__muted">
              {{ t('projects.clones.measuredOn', { date: row.measured.measuredAt.slice(0, 10) }) }}
            </span>
          </template>
          <span
            v-else
            class="pclones__muted"
          >
            {{ t('projects.clones.notMeasured') }}
          </span>
        </span>
      </template>
      <template #cactions="{ row }">
        <el-button
          icon="edit"
          type="primary"
          :aria-label="t('projects.clones.edit', { repo: row.repo })"
          :title="t('projects.clones.edit', { repo: row.repo })"
          data-test="edit-clone"
          @click="openClone(row)"
        />
      </template>
    </WorkTable>

    <el-dialog
      v-model="cloneDialog"
      v-model:form-value="cloneForm"
      :title="t('projects.clones.edit', { repo: editing ?? '' })"
      :on-submit="submitClone"
    >
      <el-form-item
        prop="strategy"
        :label="t('projects.clones.strategy')"
      >
        <el-radio-group
          v-model="cloneForm.strategy"
          is-button
        >
          <el-radio-button
            v-for="opt in strategyOptions"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </el-radio-button>
        </el-radio-group>
        <p class="wb-field-hint">{{ strategyHint(cloneForm.strategy) }}</p>
      </el-form-item>
      <template v-if="cloneForm.strategy === 'partial'">
        <el-form-item
          prop="pathsText"
          :label="t('projects.clones.paths')"
          required
        >
          <el-input
            v-model="cloneForm.pathsText"
            type="textarea"
            :rows="4"
            :placeholder="t('projects.clones.pathsPlaceholder')"
            data-test="clone-paths"
          />
          <p class="wb-field-hint">{{ t('projects.clones.pathsHint') }}</p>
        </el-form-item>
        <el-form-item
          prop="historyDays"
          :label="t('projects.clones.historyDays')"
        >
          <el-input-number
            v-model="cloneForm.historyDays"
            :min="1"
            :max="3650"
            :placeholder="String(DEFAULT_HISTORY_DAYS)"
            data-test="clone-history"
          />
          <p class="wb-field-hint">{{ t('projects.clones.historyHint') }}</p>
        </el-form-item>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
  /* Same layout as the repository set's rules (ProjectRepositorySet.vue): 14px text, the section
     split from the one above by a rule, a fact's explanation under its value. */
  .pclones {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm-large);
    padding-block: var(--spacing-lg-plus);
    border-top: 1px solid var(--el-border-color-lighter);
    font-size: var(--font-size-mini);
    color: var(--el-text-color-regular);
  }

  .pclones__title {
    margin: 0;
    font-size: var(--font-size-extra-small);
    font-weight: var(--font-weight-primary);
    color: var(--color-text-title, var(--el-text-color-primary));
  }

  .pclones__facts {
    display: grid;
    grid-template-columns: 15rem minmax(0, 1fr);
    gap: var(--spacing-md) var(--spacing-lg-plus);
    margin: 0;
  }

  .pclones__facts dt {
    padding-top: var(--spacing-xs-plus);
    color: var(--el-text-color-primary);
    font-weight: var(--font-weight-primary);
  }

  .pclones__facts dd {
    max-width: 46rem;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs-plus) var(--spacing-sm);
    min-height: 32px;
    margin: 0;
  }

  .pclones__facts dd > .pclones__muted:last-child {
    flex-basis: 100%;
  }

  .pclones__budget {
    width: 9rem;
  }

  .pclones__muted {
    margin: 0;
    font-size: var(--font-size-micro);
    line-height: var(--line-height-base);
    color: var(--el-text-color-secondary);
  }

  .pclones > .pclones__muted {
    max-width: 70ch;
  }

  .pclones__repo {
    font-family: var(--wb-font-mono);
    overflow-wrap: anywhere;
  }

  .pclones__strategy {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm-minus);
  }

  @media (max-width: 760px) {
    .pclones__facts {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--spacing-xs) 0;
    }

    .pclones__facts dd {
      margin-bottom: var(--spacing-sm);
    }
  }
</style>
