<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, nextTick, reactive, ref, watch } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import ProjectResearchClones from '@/components/ProjectResearchClones.vue'
  import DependencyScanDialog from '@/components/DependencyScanDialog.vue'
  import DependantsBulkAdd from '@/components/DependantsBulkAdd.vue'
  import NamespaceBulkAdd from '@/components/NamespaceBulkAdd.vue'
  import { integrationSettingsService as lookupService } from '@/integrations/fetchProvider'
  import type { LookupItem } from '@/integrations/contract'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import { roleLabelKey } from '@/composables/useBulkAdd'
  import {
    ProjectSetRefusal,
    REPO_CAP_MAX,
    refusalReason,
    useProjectsStore,
    type LeadRunRef,
    type ProjectLine,
    type ProjectRepository,
    type ProjectRepoRole,
  } from '@/stores/projects'
  import {
    groupByNamespace,
    lineDraft,
    lineRefs,
    refRows,
    repoOptions,
    splitRepoPath,
    type RepoOption,
  } from './projectSetRows'

  // A workbench project's repository set (design record 2026-11-04, §4.1), on the project page: the
  // key as it stands (fixed), the rules the multi-repo path reads (cap, repo tickets, intake), the
  // write and read repositories with the anchor, and the branch each repository uses on each version
  // line. Every rule is the server's; a refusal is shown beside the control that caused it, and the
  // anchor freeze names the lead runs that hold the anchor.
  const props = defineProps<{ projectId: number; isAdmin: boolean }>()

  const { t } = useI18n()
  const store = useProjectsStore()
  // Only this project's set: while its read runs, the store still holds the project shown before.
  const view = computed(() =>
    store.repositorySet?.set.projectId === props.projectId ? store.repositorySet : null,
  )

  // The runs a refused anchor move named; the read's own freeze is shown from the view.
  const refusedRuns = ref<LeadRunRef[]>([])
  const freezeRuns = computed(() =>
    refusedRuns.value.length > 0 ? refusedRuns.value : (view.value?.anchorFreeze.runs ?? []),
  )

  function load(): void {
    refusedRuns.value = []
    void store.loadRepositorySet(props.projectId)
  }
  watch(() => props.projectId, load, { immediate: true })

  // Why an edit failed; a refused anchor move also names the runs that hold the anchor.
  function refusal(e: unknown): string {
    if (e instanceof ProjectSetRefusal && e.runs.length > 0) refusedRuns.value = e.runs
    return refusalReason(e)
  }

  function fail(key: string, e: unknown): void {
    ElMessage.error(`${t(key)}: ${refusal(e)}`)
  }

  // --- the rules ---------------------------------------------------------------------------------

  const capOptions = Array.from({ length: REPO_CAP_MAX }, (_, i) => ({
    label: String(i + 1),
    value: i + 1,
  }))

  async function saveSettings(patch: {
    repoCap?: number
    intake?: boolean
    repoTickets?: boolean
  }): Promise<void> {
    try {
      await store.writeSettings(props.projectId, patch)
      ElMessage.success(t('projects.set.settingsSaved'))
    } catch (e) {
      fail('projects.set.settingsFailed', e)
    }
  }

  // --- repositories ------------------------------------------------------------------------------

  const repoDialog = ref(false)
  const editingRepo = ref<string | null>(null)
  const repoForm = reactive<{ repo: string; role: ProjectRepoRole; anchor: boolean; note: string }>(
    { repo: '', role: 'write', anchor: false, note: '' },
  )
  const roleOptions = computed(() =>
    (['write', 'read'] as const).map((value) => ({ label: t(roleLabelKey(value)), value })),
  )

  // The picker: the GitLab lookup's hits. (The forge binding registry it also listed has no
  // counterpart in the new backend: runtime bindings live in the config repository.)
  const found = ref<LookupItem[]>([])
  // The query `found` answers, so Enter knows whether the list on screen is GitLab's answer to
  // what is typed or still the previous one.
  const foundFor = ref<string | null>(null)
  const lookupDown = ref('')
  const lookupSeq = createRequestSequence()

  async function searchRepos(search: string): Promise<void> {
    const token = lookupSeq.begin()
    try {
      const { items } = await lookupService.lookup('projects', search)
      if (lookupSeq.isCurrent(token)) {
        found.value = items
        foundFor.value = search.trim().toLowerCase()
        lookupDown.value = ''
      }
    } catch (e) {
      if (lookupSeq.isCurrent(token)) lookupDown.value = refusal(e)
    }
  }

  const pickerOptions = computed((): RepoOption[] =>
    repoOptions(
      [],
      found.value,
      (view.value?.repositories ?? []).map((r) => r.repo),
      (repo) => t('projects.set.boundOption', { repo }),
    ),
  )

  // The entry row (addendum 2026-11-05, E1 and E2): picking a repository, by Enter or by click,
  // saves it at once without anchor or note; the picker then clears and keeps the focus for the
  // next one. The role stays as chosen until another project is shown: the page holds it
  // (`v-model:entry-role`), because this component is mounted per project and only on its tab.
  const entryRole = defineModel<ProjectRepoRole>('entryRole', { default: 'write' })
  const entry = reactive<{ repo: string }>({ repo: '' })
  // The last refusal, with the repository it refused and how many saves had been asked for when it
  // was shown: a save asked for before that does not clear it, so it is never dropped unseen.
  const entryRefusal = ref<{ repo: string; reason: string; shownAt: number } | null>(null)
  const entryPicker = ref<{ elRef?: { focus: () => void; blur?: () => void } } | null>(null)

  // The picker's options are read once the set is shown to an admin (UiSelect publishes no
  // focus event to read them lazily on), and again for each project the page swaps to.
  watch(
    () => (props.isAdmin && view.value ? view.value.set.projectId : null),
    (shown) => {
      if (shown === null) return
      void searchRepos('')
    },
    { immediate: true },
  )

  const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

  // One save at a time, in the order asked for, each with the role it was asked with: the store
  // takes only the newest answer of the set, and a refusal must be shown beside its own
  // repository, not beside one picked while it was saving. A repository already waiting is not
  // asked for twice.
  let entryQueue: Promise<void> = Promise.resolve()
  let entryAsked = 0
  const entryWaiting = new Set<string>()

  function saveEntry(value: string): void {
    const repo = value.trim()
    if (!repo || entryWaiting.has(repo.toLowerCase())) return
    const role = entryRole.value
    const asked = ++entryAsked
    entryWaiting.add(repo.toLowerCase())
    entryQueue = entryQueue.then(() => writeEntry(repo, role, asked))
  }

  async function writeEntry(repo: string, role: ProjectRepoRole, asked: number): Promise<void> {
    try {
      await store.writeRepository(props.projectId, { repo, role, anchor: false, note: '' })
    } catch (e) {
      entryRefusal.value = { repo, reason: refusal(e), shownAt: entryAsked }
      return
    } finally {
      entryWaiting.delete(repo.toLowerCase())
    }
    const shown = entryRefusal.value
    if (shown && (asked > shown.shownAt || sameRepo(shown.repo, repo))) entryRefusal.value = null
    ElMessage.success(t('projects.set.repoSaved'))
    // A repository picked while this one was saving stays in the picker.
    if (entry.repo.trim() === repo) entry.repo = ''
    await nextTick()
    entryPicker.value?.elRef?.focus()
  }

  // A click on an option (or Enter on one hovered with the arrow keys) picks it.
  function pickEntry(value: unknown): void {
    entry.repo = typeof value === 'string' ? value : ''
    saveEntry(entry.repo)
  }

  // Enter on the closed picker that still holds a refused path (UiSelect's `enter`): picking
  // the same path again emits nothing, so this is how it is saved again, e.g. with the other role.
  function retryEntry(): void {
    saveEntry(entry.repo)
  }

  // Enter on a typed path. el-select (no default-first-option here) picks only an option hovered
  // with the arrow keys, and UiSelect commits free text only while no option contains the
  // query; so a path GitLab lists, typed in full, would wait for ArrowDown. The row reads Enter
  // first (capture phase) and saves the typed path when it names one repository: the option it
  // equals (any case, in the option's spelling), the only option that contains it once GitLab has
  // answered this very query, or, when no option contains it, the text itself. A partial query
  // that several options contain, or one GitLab is still looking up, is left to the list. Without
  // typed text, Enter saves the path the picker holds again. After ArrowUp/ArrowDown the hovered
  // option is the list's to pick.
  let entryNavigated = false

  function typedEntry(typed: string): string | null {
    const exact = pickerOptions.value.find((o) => sameRepo(String(o.value), typed))
    if (exact) return String(exact.value)
    const q = typed.toLowerCase()
    const containing = pickerOptions.value.filter((o) => o.label.toLowerCase().includes(q))
    if (containing.length === 0) return typed
    const answered = foundFor.value === q
    return containing.length === 1 && answered ? String(containing[0].value) : null
  }

  function onEntryKeydown(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      entryNavigated = true
      return
    }
    if (e.key !== 'Enter' || e.isComposing || entryNavigated) return
    const typed = e.target instanceof HTMLInputElement ? e.target.value.trim() : ''
    const repo = typed ? typedEntry(typed) : entry.repo.trim()
    if (!repo) return
    e.preventDefault()
    e.stopPropagation()
    entryPicker.value?.elRef?.blur?.()
    entry.repo = repo
    saveEntry(repo)
  }

  function onEntryFilter(query: string): void {
    entryNavigated = false
    void searchRepos(query)
  }

  // Every repository of a namespace at once (addendum 2026-11-05, E6), with the entry row's role:
  // from a group header for its namespace, or from the entry row for one typed.
  const bulkAdd = ref<{ open: (namespace: string) => void } | null>(null)
  const openBulkAdd = (namespace: string): void => bulkAdd.value?.open(namespace)

  // Every repository that depends on one row's repository (addendum 2026-11-05, E6), read from the
  // artifact index the last scan stored, with the entry row's role.
  const dependantsAdd = ref<{ open: (repo: string) => void } | null>(null)
  const openDependants = (repo: string): void => dependantsAdd.value?.open(repo)

  function openEditRepo(r: ProjectRepository): void {
    editingRepo.value = r.repo
    Object.assign(repoForm, { repo: r.repo, role: r.role, anchor: r.anchor, note: r.note })
    repoDialog.value = true
  }

  // The dialog edits a member's role, anchor and note; adding goes through the entry row.
  async function saveRepo(): Promise<boolean | undefined> {
    const repo = repoForm.repo
    try {
      await store.writeRepository(props.projectId, {
        repo,
        role: repoForm.role,
        anchor: repoForm.role === 'write' && repoForm.anchor,
        note: repoForm.note.trim(),
      })
      ElMessage.success(t('projects.set.repoSaved'))
    } catch (e) {
      fail('projects.set.repoFailed', e)
      return false
    }
  }

  async function makeAnchor(r: ProjectRepository): Promise<void> {
    try {
      await store.writeRepository(props.projectId, {
        repo: r.repo,
        role: 'write',
        anchor: true,
        note: r.note,
      })
      ElMessage.success(t('projects.set.anchorMoved', { repo: r.repo }))
    } catch (e) {
      fail('projects.set.anchorFailed', e)
    }
  }

  async function detach(r: ProjectRepository): Promise<void> {
    try {
      await ElMessageBox.confirm(t('projects.set.detachConfirm', { repo: r.repo }))
    } catch {
      return // cancelled
    }
    try {
      await store.detachRepository(props.projectId, { repo: r.repo })
      ElMessage.success(t('projects.set.detached', { repo: r.repo }))
    } catch (e) {
      fail('projects.set.detachFailed', e)
    }
  }

  // The repositories by namespace (addendum 2026-11-05, E5): a header per namespace, its rows
  // named by their last segment under it.
  const repoGroups = computed(() => groupByNamespace(view.value?.repositories ?? []))
  const repoName = (repo: string): string => splitRepoPath(repo).name

  const repoColumns = computed(() => [
    { prop: 'repo', label: t('projects.set.repository'), template: 'repo' },
    { prop: 'role', label: t('projects.set.role'), template: 'role', width: 120 },
    { prop: 'bound', label: t('projects.set.binding'), template: 'bound', width: 150 },
    { prop: 'note', label: t('projects.set.note') },
    ...(props.isAdmin ? [{ prop: 'actions', label: '', template: 'ractions', width: 170 }] : []),
  ])

  // --- lines -------------------------------------------------------------------------------------

  const lineDialog = ref(false)
  const editingLine = ref<ProjectLine | null>(null)
  const lineForm = reactive<{ line: string; label: string }>({ line: '', label: '' })
  const refDraft = ref<Record<string, string>>({})
  // Branch options per repository, from the GitLab lookup; a branch it does not list can be typed.
  const branches = ref<Record<string, RepoOption[]>>({})
  const branchSeq = createRequestSequence()

  async function loadBranches(repos: string[]): Promise<void> {
    const token = branchSeq.begin()
    const pairs = await Promise.all(
      repos.map(async (repo) => {
        try {
          const { items } = await lookupService.lookup('branches', '', repo)
          return [repo, items.map((i) => ({ label: i.name, value: i.name }))] as const
        } catch {
          return [repo, []] as const
        }
      }),
    )
    if (branchSeq.isCurrent(token)) branches.value = Object.fromEntries(pairs)
  }

  function openLine(line: ProjectLine | null): void {
    const v = view.value
    if (!v) return
    editingLine.value = line
    Object.assign(lineForm, { line: line?.line ?? '', label: line?.label ?? '' })
    refDraft.value = lineDraft(v, line)
    lineDialog.value = true
    void loadBranches(v.repositories.map((r) => r.repo))
  }

  async function saveLine(): Promise<boolean | undefined> {
    const line = lineForm.line.trim()
    if (!line) {
      ElMessage.error(t('projects.set.lineRequired'))
      return false
    }
    try {
      await store.writeLine(props.projectId, {
        line,
        label: lineForm.label.trim() || line,
        refs: lineRefs(refDraft.value),
      })
      ElMessage.success(t('projects.set.lineSaved', { line }))
    } catch (e) {
      fail('projects.set.lineFailed', e)
      return false
    }
  }

  async function retire(line: ProjectLine): Promise<void> {
    try {
      await ElMessageBox.confirm(t('projects.set.retireConfirm', { line: line.label }))
    } catch {
      return // cancelled
    }
    try {
      await store.retireLine(props.projectId, { line: line.line })
      ElMessage.success(t('projects.set.retired', { line: line.label }))
    } catch (e) {
      fail('projects.set.retireFailed', e)
    }
  }

  const rows = computed(() => (view.value ? refRows(view.value) : []))
  const lineColumns = computed(() => [
    { prop: 'repo', label: t('projects.set.repository'), template: 'lrepo' },
    ...(view.value?.set.lines ?? []).map((l) => ({
      prop: `line:${l.line}`,
      label: l.isDefault ? t('projects.set.defaultLine', { label: l.label }) : l.label,
      template: `line:${l.line}`,
    })),
  ])
  const lines = computed(() => view.value?.set.lines ?? [])

  // UiFormDialog's `:on-submit` takes the form values; these forms read their own state.
  const submitRepo = () => saveRepo()
  const submitLine = () => saveLine()
</script>

<template>
  <div class="pset">
    <LoadErrorAlert
      v-if="store.setError !== null && !view"
      :title="t('projects.set.loadFailed')"
      :detail="store.setError"
      data-test="set-error"
      @retry="load"
    />

    <template v-else-if="view">
      <section
        class="pset__section"
        data-section="rules"
      >
        <h3 class="pset__title">{{ t('projects.set.rulesTitle') }}</h3>
        <dl class="pset__rules">
          <dt>{{ t('projects.key') }}</dt>
          <dd data-test="set-key">
            <code>{{ view.set.key }}</code>
            <span class="pset__muted">
              <AppIcon name="lock" />
              {{ t('projects.set.keyFixed') }}
            </span>
          </dd>

          <dt>{{ t('projects.set.cap') }}</dt>
          <dd>
            <el-select
              class="pset__cap"
              :model-value="view.set.settings.repoCap"
              :disabled="!isAdmin || store.setLoading"
              :clearable="false"
              :filterable="false"
              :aria-label="t('projects.set.cap')"
              data-test="set-cap"
              @update:model-value="(v: unknown) => saveSettings({ repoCap: Number(v) })"
            >
              <el-option
                v-for="opt in capOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <span class="pset__muted">{{ t('projects.set.capHint') }}</span>
          </dd>

          <dt>{{ t('projects.set.repoTickets') }}</dt>
          <dd>
            <el-switch
              :model-value="view.set.settings.repoTickets"
              :disabled="!isAdmin || store.setLoading"
              :aria-label="t('projects.set.repoTickets')"
              data-test="set-repo-tickets"
              @update:model-value="(v: unknown) => saveSettings({ repoTickets: v === true })"
            />
            <span class="pset__muted">{{ t('projects.set.repoTicketsHint') }}</span>
          </dd>

          <dt>{{ t('projects.set.intake') }}</dt>
          <dd>
            <el-switch
              :model-value="view.set.settings.intake"
              :disabled="!isAdmin || store.setLoading"
              :aria-label="t('projects.set.intake')"
              data-test="set-intake"
              @update:model-value="(v: unknown) => saveSettings({ intake: v === true })"
            />
            <span
              class="pset__muted"
              data-test="set-intake-note"
            >
              {{ t('projects.set.intakeHint') }}
            </span>
            <span
              v-if="view.ticketClaims === false"
              class="pset__warn"
              role="status"
              data-test="set-intake-claims-off"
            >
              {{ t('projects.set.intakeClaimsOff') }}
            </span>
          </dd>
        </dl>
      </section>

      <section
        class="pset__section"
        data-section="repositories"
      >
        <div class="pset__head">
          <h3 class="pset__title">{{ t('projects.set.repositoriesTitle') }}</h3>
          <DependencyScanDialog
            v-if="isAdmin"
            :project-id="projectId"
          />
        </div>
        <p class="pset__muted">{{ t('projects.set.repositoriesHint') }}</p>

        <div
          v-if="isAdmin"
          class="pset__entry"
        >
          <!-- Reads Enter before the picker does (see onEntryKeydown). -->
          <div
            class="pset__entry-picker"
            @keydown.capture="onEntryKeydown"
          >
            <el-select
              ref="entryPicker"
              class="pset__entry-select"
              :model-value="entry.repo"
              allow-create
              :clearable="false"
              :placeholder="t('projects.set.entryPlaceholder')"
              :aria-label="t('projects.set.addRepository')"
              data-test="repo-entry"
              @update:model-value="pickEntry"
              @enter="retryEntry"
              @filter="onEntryFilter"
            >
              <el-option
                v-for="opt in pickerOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
          </div>
          <el-radio-group
            v-model="entryRole"
            :aria-label="t('projects.set.role')"
            data-test="repo-entry-role"
          >
            <el-radio-button
              v-for="opt in roleOptions"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </el-radio-button>
          </el-radio-group>
          <p
            v-if="entryRole === 'read'"
            class="pset__muted pset__entry-note"
            data-test="repo-entry-read-hint"
          >
            {{ t('projects.set.readHint') }}
          </p>
          <el-button
            color="dark"
            data-test="repo-entry-namespace"
            @click="openBulkAdd('')"
          >
            <AppIcon name="layer-group" />
            {{ t('projects.set.addNamespace') }}
          </el-button>
          <p
            v-if="entryRefusal"
            class="pset__warn pset__entry-note"
            role="alert"
            data-test="repo-entry-refusal"
          >
            {{
              t('projects.set.entryRefused', {
                repo: entryRefusal.repo,
                reason: entryRefusal.reason,
              })
            }}
          </p>
          <p
            v-if="lookupDown"
            class="pset__muted pset__entry-note"
          >
            {{ t('projects.set.lookupDown', { reason: lookupDown }) }}
          </p>
        </div>

        <el-alert
          v-if="freezeRuns.length > 0"
          type="warning"
          show-icon
          :closable="false"
          :title="t('projects.set.anchorFrozen')"
          data-test="anchor-freeze"
        >
          <ul class="pset__runs">
            <li
              v-for="r in freezeRuns"
              :key="r.id"
              data-test="anchor-freeze-run"
            >
              <RouterLink :to="`/pipeline/runs/${r.id}`">
                {{ t('projects.set.freezeRun', { id: r.id, ticket: r.ticketRef }) }}
              </RouterLink>
              {{ t('projects.set.freezeRunAt', { repo: r.repo, station: r.station }) }}
            </li>
          </ul>
        </el-alert>

        <el-empty
          v-if="repoGroups.length === 0"
          :description="t('projects.set.noRepositories')"
          data-test="repo-empty"
        />
        <div
          v-else
          class="pset__groups"
        >
          <section
            v-for="group in repoGroups"
            :key="group.key"
            class="pset__group"
            :aria-label="group.namespace || t('projects.set.noNamespace')"
            data-test="repo-group"
          >
            <!-- The group's actions sit on the right (addendum 2026-11-05, E6). -->
            <header class="pset__group-head">
              <code
                v-if="group.namespace"
                class="pset__group-name"
                data-test="repo-group-name"
              >
                {{ group.namespace }}
              </code>
              <span
                v-else
                class="pset__group-name pset__group-name--none"
                data-test="repo-group-name"
              >
                {{ t('projects.set.noNamespace') }}
              </span>
              <span
                class="pset__muted"
                data-test="repo-group-count"
              >
                {{ t('projects.set.groupCount', { count: group.repositories.length }) }}
              </span>
              <el-button
                v-if="isAdmin && group.namespace"
                class="pset__group-action"
                link
                type="primary"
                :aria-label="t('projects.set.addAllOf', { namespace: group.namespace })"
                data-test="repo-group-add-all"
                @click="openBulkAdd(group.namespace)"
              >
                <AppIcon name="layer-group" />
                {{ t('projects.set.addAll') }}
              </el-button>
            </header>
            <WorkTable
              :columns="repoColumns"
              :data="group.repositories"
              :loading="store.setLoading"
              row-key="repo"
              :show-filter-select="false"
              :show-pagination="false"
              :show-toolbar="false"
            >
              <template #repo="{ row }">
                <span class="pset__repo">
                  <code
                    :title="row.repo"
                    data-test="repo-name"
                  >
                    {{ repoName(row.repo) }}
                  </code>
                  <el-tag
                    v-if="row.anchor"
                    size="small"
                    type="primary"
                    effect="dark"
                    data-test="anchor-tag"
                  >
                    <AppIcon name="anchor" />
                    {{ t('projects.set.anchor') }}
                  </el-tag>
                </span>
              </template>
              <template #role="{ row }">
                <el-tag
                  size="small"
                  :type="row.role === 'write' ? 'success' : 'info'"
                >
                  {{ t(roleLabelKey(row.role)) }}
                </el-tag>
              </template>
              <template #bound="{ row }">
                <span
                  v-if="row.role === 'read'"
                  class="pset__muted"
                >
                  {{ t('projects.set.bindingNotNeeded') }}
                </span>
                <el-tag
                  v-else
                  size="small"
                  :type="row.bound ? 'success' : 'danger'"
                  data-test="bound-tag"
                >
                  {{ row.bound ? t('projects.set.bound') : t('projects.set.unbound') }}
                </el-tag>
              </template>
              <template #ractions="{ row }">
                <div class="pset__actions">
                  <el-button
                    icon="sitemap"
                    type="primary"
                    :aria-label="t('projects.set.addDependants', { repo: row.repo })"
                    :title="t('projects.set.addDependants', { repo: row.repo })"
                    data-test="add-dependants"
                    @click="openDependants(row.repo)"
                  />
                  <el-button
                    v-if="row.role === 'write' && !row.anchor"
                    icon="anchor"
                    type="primary"
                    :disabled="view.anchorFreeze.held"
                    :aria-label="t('projects.set.makeAnchor', { repo: row.repo })"
                    :title="t('projects.set.makeAnchor', { repo: row.repo })"
                    data-test="make-anchor"
                    @click="makeAnchor(row)"
                  />
                  <el-button
                    icon="edit"
                    type="primary"
                    :aria-label="t('projects.set.editRepository', { repo: row.repo })"
                    :title="t('projects.set.editRepository', { repo: row.repo })"
                    @click="openEditRepo(row)"
                  />
                  <el-button
                    icon="trash"
                    color="danger"
                    :aria-label="t('projects.set.detach', { repo: row.repo })"
                    :title="t('projects.set.detach', { repo: row.repo })"
                    data-test="detach"
                    @click="detach(row)"
                  />
                </div>
              </template>
            </WorkTable>
          </section>
        </div>
        <NamespaceBulkAdd
          v-if="isAdmin"
          ref="bulkAdd"
          :project-id="projectId"
          :role="entryRole"
        />
        <DependantsBulkAdd
          v-if="isAdmin"
          ref="dependantsAdd"
          :project-id="projectId"
          :role="entryRole"
        />
      </section>

      <!-- Research clones (design record 2026-11-04, §6.2 and §6.3): the read repositories. -->
      <ProjectResearchClones
        :project-id="projectId"
        :is-admin="isAdmin"
      />

      <section
        class="pset__section"
        data-section="lines"
      >
        <div class="pset__head">
          <h3 class="pset__title">{{ t('projects.set.linesTitle') }}</h3>
          <el-button
            v-if="isAdmin"
            data-test="add-line"
            :disabled="view.repositories.length === 0"
            @click="openLine(null)"
          >
            <AppIcon name="plus" />
            {{ t('projects.set.addLine') }}
          </el-button>
        </div>
        <p class="pset__muted">{{ t('projects.set.linesHint') }}</p>
        <div
          v-if="isAdmin"
          class="pset__line-actions"
        >
          <span
            v-for="l in lines"
            :key="l.line"
            class="pset__line-chip"
            :data-line="l.line"
          >
            <code>{{ l.line }}</code>
            <el-button
              icon="code-branch"
              type="primary"
              size="small"
              :disabled="view.repositories.length === 0"
              :aria-label="t('projects.set.editLine', { line: l.label })"
              :title="t('projects.set.editLine', { line: l.label })"
              data-test="edit-line"
              @click="openLine(l)"
            />
            <el-button
              v-if="!l.isDefault"
              icon="trash"
              color="danger"
              size="small"
              :aria-label="t('projects.set.retire', { line: l.label })"
              :title="t('projects.set.retire', { line: l.label })"
              data-test="retire-line"
              @click="retire(l)"
            />
          </span>
        </div>
        <WorkTable
          :columns="lineColumns"
          :data="rows"
          row-key="repo"
          :show-filter-select="false"
          :show-pagination="false"
          :show-toolbar="false"
        >
          <template #empty>
            <el-empty :description="t('projects.set.noRepositories')" />
          </template>
          <template #lrepo="{ row }">
            <code>{{ row.repo }}</code>
          </template>
          <template
            v-for="l in lines"
            :key="l.line"
            #[`line:${l.line}`]="{ row }"
          >
            <code v-if="row.refs[l.line]">{{ row.refs[l.line] }}</code>
            <span
              v-else
              class="pset__muted"
            >
              {{ t('projects.set.mapDecides') }}
            </span>
          </template>
        </WorkTable>
      </section>
    </template>

    <el-dialog
      v-model="repoDialog"
      v-model:form-value="repoForm"
      :title="t('projects.set.editRepository', { repo: editingRepo ?? '' })"
      :on-submit="submitRepo"
    >
      <el-form-item
        prop="repo"
        :label="t('projects.set.repository')"
      >
        <code>{{ editingRepo }}</code>
      </el-form-item>
      <el-form-item
        prop="role"
        :label="t('projects.set.role')"
      >
        <el-radio-group
          v-model="repoForm.role"
          is-button
        >
          <el-radio-button
            v-for="opt in roleOptions"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </el-radio-button>
        </el-radio-group>
        <p class="wb-field-hint">
          {{ repoForm.role === 'write' ? t('projects.set.writeHint') : t('projects.set.readHint') }}
        </p>
      </el-form-item>
      <el-form-item
        v-if="repoForm.role === 'write'"
        prop="anchor"
        :label="t('projects.set.anchor')"
      >
        <el-checkbox
          v-model="repoForm.anchor"
          :label="t('projects.set.anchorLabel')"
          :disabled="view?.anchorFreeze.held === true"
        />
        <p class="wb-field-hint">{{ t('projects.set.anchorHint') }}</p>
      </el-form-item>
      <el-form-item
        prop="note"
        :label="t('projects.set.note')"
      >
        <el-input
          v-model="repoForm.note"
          type="textarea"
          :rows="2"
        />
      </el-form-item>
    </el-dialog>

    <el-dialog
      v-model="lineDialog"
      v-model:form-value="lineForm"
      :title="
        editingLine
          ? t('projects.set.editLine', { line: editingLine.label })
          : t('projects.set.addLine')
      "
      :on-submit="submitLine"
    >
      <el-form-item
        prop="line"
        :label="t('projects.set.lineName')"
        required
      >
        <el-input
          v-model="lineForm.line"
          :disabled="editingLine !== null"
          :placeholder="t('projects.set.lineNamePlaceholder')"
        />
      </el-form-item>
      <el-form-item
        prop="label"
        :label="t('projects.set.lineLabel')"
      >
        <el-input v-model="lineForm.label" />
      </el-form-item>
      <el-form-item
        v-for="r in view?.repositories ?? []"
        :key="r.repo"
        :prop="`ref:${r.repo}`"
        :label="r.repo"
      >
        <el-select
          v-model="refDraft[r.repo]"
          allow-create
          :placeholder="t('projects.set.mapDecides')"
          :aria-label="t('projects.set.branchFor', { repo: r.repo })"
          data-test="ref-picker"
        >
          <el-option
            v-for="opt in branches[r.repo] ?? []"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <p class="wb-field-hint">{{ t('projects.set.refHint') }}</p>
    </el-dialog>
  </div>
</template>

<style scoped>
  /* Typography is set here, not inherited: Ui's body size is 20px, far too large for a dense
     admin panel. Sections are split by a rule; a rule reads as label, then its control with the
     explanation underneath. */
  .pset {
    display: flex;
    flex-direction: column;
    font-size: var(--font-size-mini);
    color: var(--el-text-color-regular);
  }

  .pset__section {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm-large);
    padding-block: var(--spacing-lg-plus);
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .pset__section:first-of-type {
    padding-top: var(--spacing-xs);
    border-top: 0;
  }

  .pset__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
  }

  /* The entry row: the picker takes the width, the role toggle sits beside it, a refusal or a lookup
     outage wraps to its own line underneath. */
  .pset__entry {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs) var(--spacing-sm);
  }

  .pset__entry-picker {
    flex: 1 1 20rem;
    min-width: 0;
  }

  .pset__entry-select {
    width: 100%;
  }

  .pset__entry-note {
    flex-basis: 100%;
  }

  .pset__head > .pset__title {
    margin-right: auto;
  }

  .pset__title {
    margin: 0;
    font-size: var(--font-size-extra-small);
    font-weight: var(--font-weight-primary);
    color: var(--color-text-title, var(--el-text-color-primary));
  }

  .pset__rules {
    display: grid;
    grid-template-columns: 15rem minmax(0, 1fr);
    gap: var(--spacing-md) var(--spacing-lg-plus);
    margin: 0;
  }

  .pset__rules dt {
    padding-top: var(--spacing-xs-plus);
    color: var(--el-text-color-primary);
    font-weight: var(--font-weight-primary);
  }

  .pset__rules dd {
    max-width: 46rem;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs-plus) var(--spacing-sm);
    min-height: 32px;
    margin: 0;
  }

  /* A hint under a control takes its own line. */
  .pset__rules dd > .pset__muted,
  .pset__rules dd > .pset__warn {
    flex-basis: 100%;
  }

  .pset__rules code {
    font-family: var(--wb-font-mono);
    color: var(--el-text-color-primary);
  }

  .pset__cap {
    width: 6rem;
  }

  .pset__muted {
    margin: 0;
    font-size: var(--font-size-micro);
    line-height: var(--line-height-base);
    color: var(--el-text-color-secondary);
  }

  .pset__warn {
    display: block;
    margin: 0;
    font-size: var(--font-size-micro);
    line-height: var(--line-height-base);
    color: var(--el-color-warning);
  }

  /* A section's intro paragraph keeps a readable line length. */
  .pset__section > .pset__muted {
    max-width: 70ch;
  }

  .pset__repo,
  .pset__actions,
  .pset__line-chip {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm-minus);
  }

  .pset__repo code,
  .pset__line-chip code {
    font-family: var(--wb-font-mono);
    overflow-wrap: anywhere;
  }

  /* The repositories by namespace: a header line per namespace, then its rows. Every group is its
     own list with the same columns, so their widths line up; the column names are shown once, above
     the first group, and in the others are hidden from view only. */
  .pset__groups {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .pset__group-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--spacing-xs) var(--spacing-sm);
    padding-bottom: var(--spacing-xs);
    border-bottom: 1px solid var(--el-border-color-light);
  }

  .pset__group-name {
    font-family: var(--wb-font-mono);
    font-weight: var(--font-weight-primary);
    color: var(--el-text-color-primary);
    overflow-wrap: anywhere;
  }

  .pset__group-action {
    margin-left: auto;
  }

  .pset__group-name--none {
    font-family: inherit;
    font-style: italic;
  }

  /* Hidden for the eye only: a screen reader still announces each group's column names. */
  .pset__group + .pset__group :deep(.el-table__header-wrapper) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .pset__line-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-md);
  }

  .pset__runs {
    margin: 0;
    padding-left: var(--spacing-lg);
  }

  @media (max-width: 760px) {
    .pset__rules {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--spacing-xs) 0;
    }

    .pset__rules dd {
      margin-bottom: var(--spacing-sm);
    }
  }
</style>
