<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useBulkAdd, useBulkListing } from '@/composables/useBulkAdd'
  import { useDependencyScanStore, type Dependant, type ScanEdge } from '@/stores/dependencyScan'
  import { MAX_BULK_REPOSITORIES, type ProjectRepoRole } from '@/stores/projects'
  import BulkAddConfirm from './BulkAddConfirm.vue'
  import BulkAddResults from './BulkAddResults.vue'

  // Every repository that depends on one repository of the set (addendum 2026-11-05, E6), on the
  // project page. The server reads them from the artifact index the last scan stored and never
  // indexes on the read: when the index cannot answer, the dialog says a scan has to run first.
  // Direct dependants by default (open decision E-D4), dependants of dependants behind a switch.
  // The ones not in the set are confirmed, added with the entry row's role through the bulk
  // route, and each one's outcome is shown. The page opens it through `open(repo)`.
  const props = defineProps<{ projectId: number; role: ProjectRepoRole }>()

  const { t } = useI18n()
  const scan = useDependencyScanStore()

  const visible = ref(false)
  const repo = ref('')
  const transitive = ref(false)
  const {
    data: read,
    busy,
    error: readError,
    list: readDependants,
    cancel: cancelRead,
  } = useBulkListing(() => scan.listDependants(props.projectId, repo.value, transitive.value))

  const answer = computed(() => (read.value?.ok ? read.value.answer : null))
  const scanFirst = computed(() => (read.value && !read.value.ok ? read.value : null))
  const toAdd = computed<Dependant[]>(
    () => answer.value?.dependants.filter((d) => d.member === null) ?? [],
  )
  const toAddRepos = computed(() => toAdd.value.map((d) => d.project))
  const byProject = computed(() => new Map(toAdd.value.map((d) => [d.project, d])))
  const inSet = computed(
    () => answer.value?.dependants.filter((d) => d.member !== null).length ?? 0,
  )
  const { adding, addError, results, tooMany, roleLabel, confirm, reset } = useBulkAdd(
    () => props.projectId,
    () => props.role,
    () => toAddRepos.value,
  )

  function list(): void {
    reset()
    void readDependants()
  }

  function open(of: string): void {
    cancelRead()
    repo.value = of
    transitive.value = false
    visible.value = true
    list()
  }
  defineExpose({ open })

  function setTransitive(on: unknown): void {
    transitive.value = on === true
    list()
  }

  // Why each one is listed: the coordinate its manifest names, and the file that names it; a
  // dependant of a dependant also names the repository it was reached through.
  const evidenceOf = (e: ScanEdge): string =>
    t('projects.set.dependantsEvidence', {
      kind: t(`dependencyScan.kind.${e.kind}`),
      coordinate: e.evidence[0]?.coordinate ?? '',
      path: e.evidence[0]?.path ?? '',
    })
  const whyOf = (project: string): string[] =>
    byProject.value.get(project)?.edges.map(evidenceOf) ?? []
  const viaOf = (project: string): string => {
    const d = byProject.value.get(project)
    return d && d.depth > 1 ? d.via : ''
  }
</script>

<template>
  <el-dialog
    v-model="visible"
    width="min(720px, 96vw)"
    :show-footer="false"
    data-test="dependants-dialog"
  >
    <template #header>
      <span>{{ t('projects.set.dependantsTitle', { repo }) }}</span>
    </template>

    <div class="depbulk">
      <p class="depbulk__muted">{{ t('projects.set.dependantsLead') }}</p>

      <el-checkbox
        :model-value="transitive"
        :label="t('projects.set.dependantsTransitive')"
        :disabled="busy || adding || results !== null"
        data-test="dependants-transitive"
        @update:model-value="setTransitive"
      />

      <p
        v-if="busy"
        class="depbulk__muted"
        role="status"
      >
        <AppIcon name="spinner" />
      </p>

      <p
        v-if="readError"
        class="depbulk__warn"
        role="alert"
        data-test="dependants-error"
      >
        {{ t('projects.set.dependantsListFailed') }}: {{ readError }}
      </p>

      <el-alert
        v-if="scanFirst"
        type="warning"
        show-icon
        :closable="false"
        :title="t('projects.set.dependantsScanFirst')"
        data-test="dependants-scan-first"
      >
        <p class="depbulk__muted">{{ scanFirst.reason }}</p>
      </el-alert>

      <template v-if="answer && !results">
        <el-alert
          v-if="answer.truncated"
          type="warning"
          show-icon
          :closable="false"
          :title="t('projects.set.dependantsTruncated')"
          data-test="dependants-truncated"
        />
        <p
          v-if="answer.headCheck === 'unchecked'"
          class="depbulk__muted"
          data-test="dependants-unchecked"
        >
          {{ t('projects.set.dependantsUnchecked', { repo: answer.repo }) }}
        </p>
        <p
          v-if="inSet > 0"
          class="depbulk__muted"
          data-test="dependants-members"
        >
          {{ t('projects.set.dependantsMembers', { count: inSet }) }}
        </p>
        <p
          v-if="toAdd.length === 0"
          data-test="dependants-nothing"
        >
          {{ t('projects.set.dependantsNothing', { repo: answer.repo }) }}
        </p>
        <BulkAddConfirm
          v-else
          :role="role"
          :repos="toAddRepos"
          :text="
            t('projects.set.dependantsConfirmText', {
              count: toAdd.length,
              repo: answer.repo,
              role: roleLabel,
            })
          "
          :too-many-text="
            t('projects.set.dependantsTooMany', {
              max: MAX_BULK_REPOSITORIES,
              count: toAdd.length,
            })
          "
          :too-many="tooMany"
          :adding="adding"
          :add-error="addError"
          @confirm="confirm"
          @cancel="visible = false"
        >
          <template #detail="{ repo: project }">
            <span
              v-if="viaOf(project)"
              class="depbulk__muted"
            >
              {{ t('projects.set.dependantsVia', { repo: viaOf(project) }) }}
            </span>
            <span
              v-for="(why, i) in whyOf(project)"
              :key="i"
              class="depbulk__muted depbulk__why"
            >
              {{ why }}
            </span>
          </template>
        </BulkAddConfirm>
      </template>

      <BulkAddResults
        v-if="results"
        :results="results"
        @close="visible = false"
      />
    </div>
  </el-dialog>
</template>

<style scoped>
  /* A working dialog: it reads at the panel's size, not Ui's 20px body text. */
  .depbulk {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    font-size: var(--font-size-mini);
    line-height: var(--line-height-base);
    color: var(--el-text-color-regular);
  }

  .depbulk p {
    margin: 0;
  }

  .depbulk__why {
    overflow-wrap: anywhere;
  }

  .depbulk__muted {
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .depbulk__warn {
    font-size: var(--font-size-micro);
    color: var(--el-color-warning);
  }
</style>
