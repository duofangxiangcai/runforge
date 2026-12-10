<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import ProjectRepositorySet from '@/components/ProjectRepositorySet.vue'
  import ProjectMembers from '@/components/ProjectMembers.vue'
  import ProjectCopyDialog from '@/components/ProjectCopyDialog.vue'
  import { groupProjects, resolveSelection } from '@/components/projectRail'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useAuthStore } from '@/stores/auth'
  import { useProjectsStore, type Project, type ProjectRepoRole } from '@/stores/projects'

  // The /projects admin page: a narrow rail to pick a project, and the picked project beside it
  // with its repository set and its members. The open project and tab live in the query
  // (`?project=<key>&tab=members`), so a reload or a shared link opens the same view. Mutations are
  // Admin-only; the server is the real gate and the controls are hidden for everyone else.
  const { t } = useI18n()
  const { date } = useTimeFormat()
  const store = useProjectsStore()
  const auth = useAuthStore()
  const route = useRoute()
  const router = useRouter()
  const isAdmin = computed(() => auth.isAdmin)

  // Only a failed LIST read renders as the error alert; write failures are toasted per action.
  const listError = ref<string | null>(null)
  async function loadList() {
    await store.load()
    listError.value = store.error
  }
  onMounted(loadList)

  // --- rail ---
  const query = ref('')
  const groups = computed(() => groupProjects(store.projects, query.value))
  const searching = computed(() => query.value.trim() !== '')
  // The archived group starts folded; a search opens it (and holds it open), so a match there is
  // never hidden.
  const archivedOpen = ref(false)
  const showArchived = computed(() => archivedOpen.value || searching.value)

  const queryKey = computed(() =>
    typeof route.query.project === 'string' ? route.query.project : undefined,
  )
  const selectedKey = computed(() => resolveSelection(store.projects, queryKey.value))
  const selected = computed(() => store.projects.find((p) => p.key === selectedKey.value) ?? null)

  type Tab = 'repositories' | 'members'
  const tab = computed<Tab>(() => (route.query.tab === 'members' ? 'members' : 'repositories'))
  const tabs = computed(() => [
    { id: 'repositories', label: t('projects.set.repositoriesTitle') },
    { id: 'members', label: t('projects.members') },
  ])

  function queryFor(key: string, nextTab: Tab = tab.value) {
    const q: Record<string, string> = { project: key }
    if (nextTab !== 'repositories') q.tab = nextTab
    return q
  }
  function open(key: string, nextTab: Tab = tab.value) {
    void router.replace({ query: queryFor(key, nextTab) })
  }
  function setTab(value: unknown) {
    if (selectedKey.value) open(selectedKey.value, value === 'members' ? 'members' : 'repositories')
  }

  // The query always names what is open: a first visit, an unknown key or tab are replaced, so the
  // open project stays put when the list changes under it (a rename, an archive, a new project
  // sorting first) and the address can be shared as it is.
  watch(
    [selectedKey, () => route.query],
    ([key]) => {
      if (!key) return
      const want = queryFor(key)
      const have = route.query
      const same =
        have.project === want.project &&
        have.tab === want.tab &&
        Object.keys(have).length === Object.keys(want).length
      if (!same) void router.replace({ query: want })
    },
    { immediate: true },
  )

  // The role of the repository set's entry row (addendum 2026-11-05, E2) is held here, not in the
  // set's component, which is mounted per project and only on its tab: it stays across the tabs
  // and starts as write when another project is shown.
  const entryRole = ref<ProjectRepoRole>('write')
  let entryRoleOf: number | null = null
  watch(
    () => selected.value?.id ?? null,
    (id) => {
      if (id === null || id === entryRoleOf) return
      entryRoleOf = id
      entryRole.value = 'write'
    },
    { immediate: true },
  )

  // An archived pick unfolds its group, so the highlighted row is always in view.
  watch(
    selected,
    (p) => {
      if (p?.status === 'archived') archivedOpen.value = true
    },
    { immediate: true },
  )

  // --- create / edit dialog ---
  const dialogOpen = ref(false)
  const editingId = ref<number | null>(null)
  const form = reactive({ key: '', name: '', description: '' })

  function openAdd() {
    editingId.value = null
    Object.assign(form, { key: '', name: '', description: '' })
    dialogOpen.value = true
  }
  function openEdit(p: Project) {
    editingId.value = p.id
    Object.assign(form, { key: p.key, name: p.name, description: p.description })
    dialogOpen.value = true
  }

  function fail(key: string, e: unknown) {
    ElMessage.error(e instanceof Error ? `${t(key)}: ${e.message}` : t(key))
  }

  // Return false to keep the dialog open on error (Ui contract). A new project opens at once.
  async function handleSave(values: Record<string, unknown>) {
    const input = {
      key: String(values.key ?? '').trim(),
      name: String(values.name ?? '').trim(),
      description: String(values.description ?? '').trim(),
    }
    try {
      if (editingId.value == null) await store.create(input)
      else await store.update(editingId.value, input)
      ElMessage.success(t('projects.saved'))
    } catch (e) {
      fail('projects.saveFailed', e)
      return false
    }
    if (editingId.value == null) open(input.key, 'repositories')
  }

  // --- copy (addendum 2026-11-05, E7) ---
  // The dialog shows its own refusals; a copy opens at once, as a new project does.
  const copyDialog = ref<InstanceType<typeof ProjectCopyDialog> | null>(null)
  function openCopy(p: Project) {
    copyDialog.value?.open(p)
  }
  function copied(copy: Project) {
    ElMessage.success(t('projects.copy.done', { key: copy.key }))
    open(copy.key, 'repositories')
  }

  // The archive button goes with the archive, so focus moves to the project's name instead of
  // falling back to the page.
  const nameEl = ref<HTMLElement | null>(null)
  async function archive(p: Project) {
    try {
      await ElMessageBox.confirm(t('projects.archiveConfirm'))
    } catch {
      return // cancelled
    }
    try {
      await store.archive(p.id)
      ElMessage.success(t('projects.archivedToast'))
      await nextTick()
      nameEl.value?.focus()
    } catch (e) {
      fail('projects.archiveFailed', e)
    }
  }
</script>

<template>
  <AppPage :loading="store.loading && store.projects.length === 0">
    <template #header>
      <PageHeader :title="t('projects.title')">
        <template
          v-if="isAdmin"
          #actions
        >
          <el-button
            type="primary"
            data-test="add-project"
            @click="openAdd"
          >
            <AppIcon name="plus" />
            {{ t('projects.add') }}
          </el-button>
        </template>
      </PageHeader>
    </template>

    <LoadErrorAlert
      v-if="listError !== null"
      data-test="projects-error"
      :title="t('projects.loadFailed')"
      :detail="listError"
      @retry="loadList"
    />

    <div
      v-else-if="!store.loading && store.projects.length === 0"
      class="pj-none"
      data-test="projects-none"
    >
      <AppIcon
        name="folder-open"
        class="pj-none__icon"
      />
      <h3 class="pj-none__title">{{ t('projects.noProjects') }}</h3>
      <p class="pj-none__text">{{ t('projects.noProjectsHint') }}</p>
      <el-button
        v-if="isAdmin"
        type="primary"
        @click="openAdd"
      >
        <AppIcon name="plus" />
        {{ t('projects.add') }}
      </el-button>
    </div>

    <div
      v-else
      class="pj-split"
    >
      <nav
        class="pj-rail"
        :aria-label="t('projects.title')"
      >
        <div class="pj-rail__search">
          <el-input
            v-model="query"
            :placeholder="t('projects.search')"
            :aria-label="t('projects.search')"
            clearable
            data-test="project-search"
          >
            <template #prefix>
              <AppIcon name="search" />
            </template>
          </el-input>
        </div>

        <div class="pj-rail__scroll">
          <ul class="pj-rail__list">
            <li
              v-for="p in groups.active"
              :key="p.key"
            >
              <RouterLink
                v-slot="{ href, navigate }"
                :to="{ query: queryFor(p.key) }"
                replace
                custom
              >
                <a
                  :href="href"
                  class="pj-item"
                  :class="{ 'is-current': p.key === selectedKey }"
                  :aria-current="p.key === selectedKey ? 'page' : undefined"
                  :data-project="p.key"
                  @click="navigate"
                >
                  <span class="pj-item__name">{{ p.name }}</span>
                  <span class="pj-item__key">{{ p.key }}</span>
                </a>
              </RouterLink>
            </li>
          </ul>

          <p
            v-if="query.trim() && groups.active.length === 0 && groups.archived.length === 0"
            class="pj-rail__nomatch"
            data-test="project-nomatch"
          >
            {{ t('projects.noMatch', { query: query.trim() }) }}
          </p>

          <template v-if="groups.archived.length > 0">
            <button
              type="button"
              class="pj-rail__group"
              :aria-expanded="showArchived"
              :disabled="searching"
              data-test="archived-toggle"
              @click="archivedOpen = !archivedOpen"
            >
              <AppIcon
                :name="showArchived ? 'chevron-down' : 'chevron-right'"
                class="pj-rail__chevron"
              />
              {{ t('projects.archived') }}
              <span class="pj-rail__count">{{ groups.archived.length }}</span>
            </button>
            <ul
              v-if="showArchived"
              class="pj-rail__list"
            >
              <li
                v-for="p in groups.archived"
                :key="p.key"
              >
                <RouterLink
                  v-slot="{ href, navigate }"
                  :to="{ query: queryFor(p.key) }"
                  replace
                  custom
                >
                  <a
                    :href="href"
                    class="pj-item is-archived"
                    :class="{ 'is-current': p.key === selectedKey }"
                    :aria-current="p.key === selectedKey ? 'page' : undefined"
                    :data-project="p.key"
                    @click="navigate"
                  >
                    <span class="pj-item__name">{{ p.name }}</span>
                    <span class="pj-item__key">{{ p.key }}</span>
                  </a>
                </RouterLink>
              </li>
            </ul>
          </template>
        </div>
      </nav>

      <article
        v-if="selected"
        class="pj-detail"
        data-test="project-detail"
      >
        <header class="pj-detail__head">
          <div class="pj-detail__ident">
            <div class="pj-detail__titlerow">
              <h3
                ref="nameEl"
                class="pj-detail__name"
                tabindex="-1"
              >
                {{ selected.name }}
              </h3>
              <el-tag
                v-if="selected.status === 'archived'"
                type="info"
                size="small"
              >
                {{ t('projects.archived') }}
              </el-tag>
            </div>
            <p class="pj-detail__meta">
              <code class="pj-detail__key">{{ selected.key }}</code>
              <span>
                {{
                  t('projects.createdBy', {
                    who: selected.createdBy,
                    date: date(selected.createdAt),
                  })
                }}
              </span>
            </p>
            <p
              class="pj-detail__desc"
              :class="{ 'is-empty': !selected.description }"
            >
              {{ selected.description || t('projects.noDescription') }}
            </p>
          </div>
          <div
            v-if="isAdmin"
            class="pj-detail__actions"
          >
            <el-button
              type="default"
              data-test="edit-project"
              @click="openEdit(selected)"
            >
              <AppIcon name="edit" />
              {{ t('projects.editShort') }}
            </el-button>
            <el-button
              v-if="selected.status === 'active'"
              type="default"
              data-test="copy-project"
              @click="openCopy(selected)"
            >
              <AppIcon name="copy" />
              {{ t('projects.copy.action') }}
            </el-button>
            <el-button
              v-if="selected.status === 'active'"
              type="danger"
              data-test="archive-project"
              @click="archive(selected)"
            >
              <AppIcon name="archive" />
              {{ t('projects.archiveShort') }}
            </el-button>
          </div>
        </header>

        <el-tabs
          :model-value="tab"
          class="pj-detail__tabs"
          data-test="project-tabs"
          @update:model-value="setTab"
        >
          <el-tab-pane
            v-for="item in tabs"
            :key="item.id"
            :label="item.label"
            :name="item.id"
          />
        </el-tabs>

        <div class="pj-detail__body">
          <ProjectRepositorySet
            v-if="tab === 'repositories'"
            :key="`set-${selected.id}`"
            v-model:entry-role="entryRole"
            :project-id="selected.id"
            :is-admin="isAdmin"
          />
          <ProjectMembers
            v-else
            :project-id="selected.id"
            :is-admin="isAdmin"
          />
        </div>
      </article>
    </div>

    <el-dialog
      v-model="dialogOpen"
      v-model:form-value="form"
      :title="editingId == null ? t('projects.add') : t('projects.edit')"
      :on-submit="handleSave"
    >
      <el-form-item
        prop="key"
        :label="t('projects.key')"
        required
      >
        <el-input
          v-model="form.key"
          :placeholder="t('projects.keyPlaceholder')"
          :disabled="editingId != null"
        />
        <p class="wb-field-hint">
          {{ editingId == null ? t('projects.keyHint') : t('projects.keyLocked') }}
        </p>
      </el-form-item>
      <el-form-item
        prop="name"
        :label="t('projects.name')"
        required
      >
        <el-input
          v-model="form.name"
          :placeholder="t('projects.namePlaceholder')"
        />
      </el-form-item>
      <el-form-item
        prop="description"
        :label="t('projects.description')"
      >
        <el-input
          v-model="form.description"
          type="textarea"
          :rows="3"
          :placeholder="t('projects.descriptionPlaceholder')"
        />
      </el-form-item>
    </el-dialog>

    <ProjectCopyDialog
      ref="copyDialog"
      @copied="copied"
    />
  </AppPage>
</template>

<style scoped>
  /* Full height: the page body becomes a flex column so the split fills the viewport, and the rail
     and the detail each scroll on their own. */
  .app-page {
    display: flex;
    flex-direction: column;
    height: 100%;
    margin-block: 0;
  }

  :deep(.app-page__body) {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .pj-split {
    flex: 1 1 auto;
    min-height: 0;
    display: grid;
    grid-template-columns: 17rem minmax(0, 1fr);
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--radius-lg);
    background: var(--el-bg-color);
    overflow: hidden;
  }

  /* --- rail: the shell menu's rail colours, so picking a project reads like picking a page --- */

  .pj-rail {
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--wb-menu-rail-bg);
    border-right: 1px solid var(--el-border-color-light);
  }

  .pj-rail__search {
    padding: var(--spacing-sm-large) var(--spacing-sm-large) var(--spacing-sm);
  }

  .pj-rail__scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: var(--spacing-sm-large);
  }

  .pj-rail__list {
    list-style: none;
    margin: 0;
    padding: 0 var(--spacing-sm);
  }

  .pj-item {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xxs);
    width: 100%;
    padding: var(--spacing-sm) var(--spacing-sm-large);
    border: 0;
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--el-text-color-primary);
    font: inherit;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
  }

  .pj-item:hover {
    background: var(--wb-menu-hover);
  }

  .pj-item:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  .pj-item.is-current {
    background: var(--wb-menu-current-bg);
  }

  .pj-item.is-current::before {
    content: '';
    position: absolute;
    inset: var(--spacing-sm) auto var(--spacing-sm) 0;
    width: 3px;
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    background: var(--wb-menu-marker);
  }

  .pj-item__name {
    font-size: var(--font-size-mini);
    font-weight: var(--font-weight-primary);
    line-height: 1.3;
    overflow-wrap: anywhere;
  }

  .pj-item__key {
    font-family: var(--wb-font-mono);
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
    overflow-wrap: anywhere;
  }

  .pj-item.is-archived .pj-item__name {
    color: var(--el-text-color-secondary);
  }

  .pj-rail__group {
    display: flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
    width: calc(100% - 2 * var(--spacing-sm));
    margin: var(--spacing-sm-large) var(--spacing-sm) var(--spacing-xs);
    padding: var(--spacing-xs) var(--spacing-xs-plus);
    border: 0;
    border-top: 1px solid var(--el-border-color-light);
    padding-top: var(--spacing-sm-large);
    background: transparent;
    color: var(--el-text-color-secondary);
    font: inherit;
    font-size: var(--font-size-micro);
    cursor: pointer;
  }

  .pj-rail__group:disabled {
    cursor: default;
  }

  .pj-rail__group:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .pj-rail__chevron {
    width: 0.75rem;
  }

  .pj-rail__count {
    margin-left: auto;
  }

  .pj-rail__nomatch {
    margin: var(--spacing-sm) var(--spacing-md);
    color: var(--el-text-color-secondary);
    font-size: var(--font-size-micro);
  }

  /* --- detail --- */

  .pj-detail {
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    scrollbar-gutter: stable;
    padding: var(--spacing-lg-plus) var(--spacing-xl-plus) var(--spacing-xl);
  }

  .pj-detail__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--spacing-lg-plus);
  }

  .pj-detail__ident {
    min-width: 0;
  }

  .pj-detail__titlerow {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm-large);
  }

  .pj-detail__name {
    margin: 0;
    outline: none;
    font-size: var(--font-size-large);
    font-weight: var(--font-weight-primary);
    line-height: 1.2;
    color: var(--color-text-title, var(--el-text-color-primary));
    overflow-wrap: anywhere;
  }

  .pj-detail__meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--spacing-sm-large);
    margin: var(--spacing-sm) 0 0;
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .pj-detail__key {
    padding: 1px var(--spacing-xs-plus);
    border-radius: var(--radius-base);
    background: var(--el-fill-color-light);
    color: var(--el-text-color-regular);
    font-family: var(--wb-font-mono);
  }

  .pj-detail__desc {
    max-width: 70ch;
    margin: var(--spacing-sm-large) 0 0;
    font-size: var(--font-size-mini);
    line-height: var(--line-height-base);
    color: var(--el-text-color-regular);
    white-space: pre-line;
  }

  .pj-detail__desc.is-empty {
    color: var(--el-text-color-placeholder);
  }

  .pj-detail__actions {
    display: flex;
    flex-shrink: 0;
    gap: var(--spacing-sm);
  }

  .pj-detail__tabs {
    margin-top: var(--spacing-lg-plus);
  }

  .pj-detail__body {
    padding-top: var(--spacing-md);
  }

  /* --- no projects at all --- */

  .pj-none {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--spacing-sm);
    margin: var(--spacing-3xl) auto;
    max-width: 28rem;
    text-align: center;
  }

  .pj-none__icon {
    font-size: 2.5rem;
    color: var(--el-text-color-placeholder);
  }

  .pj-none__title {
    margin: var(--spacing-sm) 0 0;
    font-size: var(--font-size-extra-small);
    font-weight: var(--font-weight-primary);
    color: var(--el-text-color-primary);
  }

  .pj-none__text {
    margin: 0 0 var(--spacing-sm);
    font-size: var(--font-size-mini);
    color: var(--el-text-color-secondary);
  }

  /* Narrow screens: the rail sits above the detail and keeps to a few rows. */
  @media (max-width: 760px) {
    .pj-split {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
    }

    .pj-rail {
      max-height: 14rem;
      border-right: 0;
      border-bottom: 1px solid var(--el-border-color-light);
    }

    .pj-detail {
      padding: var(--spacing-md);
    }

    .pj-detail__head {
      flex-direction: column;
    }
  }
</style>
