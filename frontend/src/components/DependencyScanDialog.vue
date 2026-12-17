<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import {
    isScanBusy,
    useDependencyScanStore,
    type EdgeKind,
    type ScanSaveResult,
  } from '@/stores/dependencyScan'
  import { useProjectsStore, type ProjectRepoRole } from '@/stores/projects'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import {
    carrySelection,
    dependantsIndex,
    edgesToSave,
    nodesToSave,
    offeredNamespaces,
    scanRows,
    tickDependants,
    tickNamespace,
  } from './dependencyScanTree'
  import { splitRepoPath } from './projectSetRows'

  // A workbench project's dependency scan (design record 2026-11-04, §7), opened from the project
  // page's repository set: start a scan from the project's repositories on a line, follow its
  // progress, tick the repositories the project should hold (write or read) and save them with the
  // build edges between them. The scan follows the set (addendum 2026-11-05, E3): the dialog starts
  // one itself when the project has none or its set changed since, and after a save that added
  // repositories. The button opens it; the dialog owns everything else, so the page that hosts it
  // only places it.
  const props = defineProps<{ projectId: number }>()

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const scan = useDependencyScanStore()
  const projects = useProjectsStore()

  const open = ref(false)
  // Whether the dialog should start a scan of its own (addendum 2026-11-05, E3). Armed when it
  // opens and after a save; checked on every status read until decided, so it starts at most one
  // scan each time it is armed and never loops.
  let wantScan = false
  // Set once the dialog is unmounted: nothing it started may land in the shared stores after that.
  let disposed = false
  // A save answered after the dialog closed (or after a newer save) must not fill it again.
  const saves = createRequestSequence()
  const set = computed(() => projects.repositorySet)
  const members = computed(() => set.value?.set.repositories ?? [])

  // --- the request ------------------------------------------------------------------------------

  const line = ref('')
  const roots = ref<string[]>([])
  const lineOptions = computed(() =>
    (set.value?.set.lines ?? []).map((l) => ({ label: l.label, value: l.line })),
  )
  // Every repository of the project, write and read (addendum 2026-11-05, E3, open decision E-D1).
  const rootOptions = computed(() => members.value.map((r) => ({ label: r.repo, value: r.repo })))
  // The first status read after opening sets the line the last scan ran on, see `takeLastLine`.
  let lineFromLast = false

  function openDialog(): void {
    const lines = set.value?.set.lines ?? []
    line.value = (lines.find((l) => l.isDefault) ?? lines[0])?.line ?? ''
    lineFromLast = true
    roots.value = rootOptions.value.map((o) => o.value)
    saved.value = null
    autoFailed.value = false
    wantScan = true
    open.value = true
    void refresh()
  }

  // A rescan, by hand or by the dialog, reads the line the last scan ran on while the project
  // still has that line (addendum 2026-11-05, E3); otherwise the default line stays.
  function takeLastLine(): void {
    if (!lineFromLast) return
    lineFromLast = false
    const ran = scan.view?.last?.request.line
    if (ran && lineOptions.value.some((o) => o.value === ran)) line.value = ran
  }

  // --- status and polling -----------------------------------------------------------------------

  const POLL_MS = 1500
  let timer: ReturnType<typeof setTimeout> | null = null

  function stopPolling(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  const mine = (x: { projectId: number } | null | undefined): boolean =>
    x?.projectId === props.projectId

  async function refresh(): Promise<void> {
    stopPolling()
    if (disposed) return
    // A read a newer one (a start, a close) replaced judges nothing: the view is no longer its own,
    // and whatever replaced it reads again.
    const landed = await scan.load(props.projectId)
    if (!landed || disposed || !open.value) return
    takeLastLine()
    if (startIfStale()) return
    // Poll while any scan runs: another project's scan holds the one slot, and this one may wait.
    const v = scan.view
    if (v?.state === 'running' || mine(v?.pending)) {
      timer = setTimeout(() => void refresh(), POLL_MS)
    }
  }

  // --- the scan follows the set (addendum 2026-11-05, E3) ----------------------------------------

  // Starts a scan when the last finished one does not cover the project's set (none, or another
  // set). Never beside one of this project's (running or waiting), never ahead of another
  // project's: while any scan holds the slot it stays armed and decides on the first idle read.
  // This project's own running scan may have been asked for before a save changed the set, so it
  // is judged once it has finished, by the set it recorded.
  function startIfStale(): boolean {
    const v = scan.view
    if (disposed || !wantScan || !open.value || !v || scan.error) return false
    if (!v.configured) {
      wantScan = false
      return false
    }
    if (v.state === 'running' || mine(v.running) || mine(v.pending)) return false
    wantScan = false
    if (roots.value.length === 0 || !scan.staleFor(members.value.map((m) => m.repo))) return false
    void start(true)
    return true
  }

  watch(open, (isOpen) => {
    if (isOpen) return
    stopPolling()
    scan.stopReading()
    saves.cancel()
    saving.value = false
  })
  // Unmounted while open (the page went away): the closing watcher no longer runs, so the dialog
  // stops its polling, its auto start and a save in flight itself.
  onBeforeUnmount(() => {
    disposed = true
    wantScan = false
    stopPolling()
    scan.stopReading()
    saves.cancel()
  })

  const view = computed(() => scan.view)
  const running = computed(() => view.value?.state === 'running')
  const busyElsewhere = computed(
    () => running.value && view.value?.running?.projectId !== props.projectId,
  )
  const progress = computed(() => (scan.runningHere ? view.value?.running?.progress : null))
  const percentage = computed(() => {
    const p = progress.value
    if (!p || p.total === 0) return 0
    const share = { index: [0, 80], roots: [80, 95], tree: [95, 100] }[p.phase]
    return Math.round(share[0] + ((share[1] - share[0]) * p.done) / p.total)
  })
  const progressText = computed(() => {
    const p = progress.value
    if (!p) return t('dependencyScan.waiting')
    return t(`dependencyScan.phase.${p.phase}`, { done: p.done, total: p.total })
  })
  const last = computed(() => view.value?.last ?? null)
  const result = computed(() =>
    last.value?.outcome === 'done' ? (last.value.result ?? null) : null,
  )

  // A start is in flight: the start button waits for it, so a click cannot ask for a second one.
  const starting = ref(false)
  // The dialog's own start failed: the empty list says so instead of inviting a first scan.
  const autoFailed = ref(false)

  // `auto`: started by the dialog itself; what the last save refused stays in view. A start by
  // hand disarms the dialog's own, so the two never both ask.
  async function start(auto = false): Promise<void> {
    if (!auto) {
      wantScan = false
      autoFailed.value = false
    }
    starting.value = true
    try {
      await scan.start(props.projectId, { line: line.value, roots: roots.value })
    } catch (e) {
      if (disposed) return
      if (auto) autoFailed.value = true
      // The slot is taken (another project's scan runs or waits): say so, and show what holds it.
      if (isScanBusy(e)) {
        ElMessage.error(t('dependencyScan.startBusy'))
        if (open.value) void refresh()
      } else {
        ElMessage.error(`${t('dependencyScan.startFailed')}: ${(e as Error).message}`)
      }
      return
    } finally {
      starting.value = false
    }
    if (disposed || !open.value) return
    if (!auto) saved.value = null
    await refresh()
  }

  async function cancel(): Promise<void> {
    try {
      await scan.cancel(props.projectId)
      ElMessage.success(t('dependencyScan.cancelled'))
    } catch (e) {
      ElMessage.error(`${t('dependencyScan.cancelFailed')}: ${(e as Error).message}`)
    }
    // The cancel's own read replaced a poll in flight: poll again while the scan winds down.
    if (open.value) await refresh()
  }

  // What the index read: the configured group, or (none set) the namespaces of the repositories
  // the scan named. A root that could not be listed is warned about, not named here.
  const failedRoots = computed(() => result.value?.index.failedGroups ?? [])
  const indexLine = computed(() => {
    const r = result.value
    if (!r) return ''
    const counts = { indexed: r.indexedProjects, read: r.index.read }
    const failed = new Set(failedRoots.value.map((g) => g.group.toLowerCase()))
    const roots = (r.index.roots ?? []).filter((g) => !failed.has(g.toLowerCase())).join(', ')
    if (r.index.listing !== 'ok' || !r.index.rootsFrom) return t('dependencyScan.indexOnly', counts)
    return r.index.rootsFrom === 'namespaces'
      ? t('dependencyScan.indexNamespaces', { roots, ...counts })
      : t('dependencyScan.indexGroup', { roots, ...counts })
  })

  // --- the list and the selection ---------------------------------------------------------------

  const rows = computed(() => (result.value ? scanRows(result.value) : []))
  const selection = ref<Record<string, ProjectRepoRole>>({})
  // The set the selection was last derived from (see `carrySelection`): a member tick that only
  // shows the role it had there yields to the set's current role.
  let basis: { repo: string; role: ProjectRepoRole }[] = []
  // Every poll brings a new view object, so the selection follows the finished scan it belongs to
  // and the set, not the object: ticks set while another scan runs survive the polling. A newly
  // finished scan, or a changed set, keeps the admin's ticks for the repositories still offered
  // (addendum 2026-11-05, E3), and members take the role the set gives them; while no result is
  // shown the ticks are kept for the next one.
  watch(
    () => [
      result.value ? `${result.value.projectId} ${last.value?.finishedAt ?? ''}` : null,
      members.value.map((m) => `${m.repo.toLowerCase()} ${m.role}`).join(','),
    ],
    () => {
      if (!result.value) return
      selection.value = carrySelection(selection.value, basis, members.value, result.value)
      basis = members.value.map((m) => ({ repo: m.repo, role: m.role }))
    },
    { immediate: true },
  )
  const picked = (project: string): boolean => selection.value[project.toLowerCase()] !== undefined

  // A newly ticked repository is read-only until the admin says otherwise. A member stays ticked:
  // a save adds and changes repositories, it never removes one, so unticking it would do nothing.
  function pick(project: string, on: unknown): void {
    const key = project.toLowerCase()
    const next = { ...selection.value }
    if (on) next[key] = next[key] ?? 'read'
    else delete next[key]
    selection.value = next
  }

  function setRole(project: string, role: unknown): void {
    selection.value = { ...selection.value, [project.toLowerCase()]: role as ProjectRepoRole }
  }

  // Every offered row of one namespace at once (addendum 2026-11-05, E6): only rows this scan
  // found, never a member, nothing asked of the server. The ticks are read-only, as one by hand.
  const tickNs = ref('')
  const namespaceOptions = computed(() =>
    offeredNamespaces(rows.value, members.value).map((ns) => ({ label: ns, value: ns })),
  )
  // A namespace no longer offered (its rows joined the set, or a new scan lacks them) is no choice.
  watch(namespaceOptions, (options) => {
    if (tickNs.value && !options.some((o) => o.value === tickNs.value)) tickNs.value = ''
  })
  function tickAll(): void {
    if (!tickNs.value) return
    selection.value = tickNamespace(rows.value, members.value, selection.value, tickNs.value)
  }

  // Every offered row that depends on one row (addendum 2026-11-05, E6), from this scan's edges
  // only: direct by default (open decision E-D4), dependants of dependants behind the switch.
  const dependantsTransitive = ref(false)
  function tickDependantsOf(project: string): void {
    if (!result.value) return
    selection.value = tickDependants(
      result.value,
      members.value,
      selection.value,
      project,
      dependantsTransitive.value,
    )
  }

  // What each row shows beyond the scan's own data, worked out once per result, set and switch
  // rather than per row and render: its offered dependants (one reverse index over the edges), its
  // role in the project, and its path as namespace and name (addendum 2026-11-05, E5).
  const dependantsOfRow = computed(() =>
    result.value ? dependantsIndex(result.value, members.value) : () => [],
  )
  const listRows = computed(() => {
    const roles = new Map(members.value.map((m) => [m.repo.toLowerCase(), m.role]))
    const dependantsOf = dependantsOfRow.value
    return rows.value.map((row) => ({
      ...row,
      dependants: dependantsOf(row.project, dependantsTransitive.value),
      memberRole: roles.get(row.project.toLowerCase()),
      path: splitRepoPath(row.project),
    }))
  })

  const roleOptions = computed(() => [
    { label: t('dependencyScan.roleWrite'), value: 'write' },
    { label: t('dependencyScan.roleRead'), value: 'read' },
  ])

  const saveEdges = ref(true)
  const candidateEdges = computed(() =>
    result.value ? edgesToSave(result.value, selection.value, members.value) : [],
  )
  const nodes = computed(() => (result.value ? nodesToSave(result.value, selection.value) : []))
  const edges = computed(() => (saveEdges.value ? candidateEdges.value : []))

  const kindLabel = (kind: EdgeKind): string => t(`dependencyScan.kind.${kind}`)
  // Rows below a start repository step in; deeper than three steps they stay at three.
  const indent = (depth: number): string => `calc(${Math.min(depth, 3)} * 1.75rem)`

  // No result to list: why, so the line under the request never invites a scan that is starting
  // or just failed to.
  const emptyText = computed(() => {
    if (starting.value) return t('dependencyScan.starting')
    if (autoFailed.value) return t('dependencyScan.autoStartFailed')
    return t('dependencyScan.empty')
  })

  // --- saving -----------------------------------------------------------------------------------

  const saving = ref(false)
  const saved = ref<ScanSaveResult | null>(null)
  const refused = computed(() => saved.value?.nodes.filter((n) => n.outcome === 'refused') ?? [])

  async function save(): Promise<void> {
    const token = saves.begin()
    const edgeCount = edges.value.length
    const before = new Set(members.value.map((m) => m.repo.toLowerCase()))
    saving.value = true
    try {
      const out = await scan.save(props.projectId, { nodes: nodes.value, edges: edges.value })
      if (!saves.isCurrent(token)) return
      saved.value = out
      const written = out.nodes.filter((n) => n.outcome === 'written').length
      if (out.pairs && !out.pairs.ok) {
        ElMessage.error(
          `${t('dependencyScan.pairsFailed')}: ${out.pairs.errors.map((e) => e.reason).join('; ')}`,
        )
      } else {
        ElMessage.success(t('dependencyScan.saved', { repositories: written, edges: edgeCount }))
      }
      await projects.loadRepositorySet(props.projectId)
      if (!saves.isCurrent(token)) return
      // A repository the save added is a start too; the starts the admin unticked stay off.
      const added = members.value
        .map((m) => m.repo)
        .filter((r) => !before.has(r.toLowerCase()) && !roots.value.includes(r))
      if (added.length > 0) roots.value = [...roots.value, ...added]
      // A save that added repositories changed the set: the next scan starts at once, so their own
      // dependencies appear without a click (addendum 2026-11-05, E3).
      wantScan = true
      void refresh()
    } catch (e) {
      ElMessage.error(`${t('dependencyScan.saveFailed')}: ${(e as Error).message}`)
    } finally {
      if (saves.isCurrent(token)) saving.value = false
    }
  }
</script>

<template>
  <el-button
    class="dscan-open"
    type="default"
    data-test="open-dependency-scan"
    @click="openDialog"
  >
    <AppIcon name="project-diagram" />
    {{ t('dependencyScan.open') }}
  </el-button>

  <!-- The body is the dialog's one scroll area (addendum 2026-11-05, E4). Its padding is moved off
       the block axis onto `.dscan`, so the status line and the save bar stick to the body's edges
       with nothing showing through above or below them. -->
  <el-dialog
    v-model="open"
    width="min(960px, 96vw)"
    body-max-height="var(--dialog-body-max-height-lg)"
    body-padding="0 var(--spacing-lg-minus)"
    :show-footer="false"
    data-test="dependency-scan-dialog"
  >
    <template #header>
      <span>{{ t('dependencyScan.title') }}</span>
    </template>

    <div class="dscan">
      <p class="dscan__lead">{{ t('dependencyScan.lead') }}</p>

      <el-alert
        v-if="view && !view.configured"
        type="warning"
        show-icon
        :closable="false"
        :title="t('dependencyScan.notConfigured')"
        data-test="scan-not-configured"
      />
      <el-alert
        v-if="scan.error"
        type="error"
        show-icon
        :closable="false"
        :title="scan.error"
        data-test="scan-error"
      />

      <section
        class="dscan__request"
        :aria-label="t('dependencyScan.requestLabel')"
      >
        <label class="dscan__field dscan__field--line">
          <span class="dscan__label">{{ t('dependencyScan.line') }}</span>
          <el-select
            v-model="line"
            :clearable="false"
            :filterable="false"
            :disabled="running"
            :aria-label="t('dependencyScan.line')"
            data-test="scan-line"
          >
            <el-option
              v-for="opt in lineOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </label>
        <div class="dscan__field dscan__field--roots">
          <span class="dscan__label">{{ t('dependencyScan.roots') }}</span>
          <el-checkbox-group
            v-if="rootOptions.length > 0"
            v-model="roots"
            :options="rootOptions"
            data-test="scan-roots"
          />
          <span
            v-else
            class="dscan__muted"
          >
            {{ t('dependencyScan.noRoots') }}
          </span>
        </div>
        <div class="dscan__actions">
          <el-button
            v-if="!scan.runningHere"
            type="primary"
            :disabled="
              roots.length === 0 || busyElsewhere || view?.configured === false || starting
            "
            data-test="scan-start"
            @click="start()"
          >
            <el-icon><Search /></el-icon>
            {{ result ? t('dependencyScan.rescan') : t('dependencyScan.start') }}
          </el-button>
          <el-button
            v-else
            type="danger"
            data-test="scan-cancel"
            @click="cancel"
          >
            <AppIcon name="stop-circle" />
            {{ t('dependencyScan.cancel') }}
          </el-button>
        </div>
      </section>

      <p
        v-if="busyElsewhere"
        class="dscan__muted"
        data-test="scan-busy"
      >
        {{ t('dependencyScan.busyElsewhere', { project: view?.running?.projectId ?? '' }) }}
      </p>

      <div
        v-if="scan.runningHere"
        class="dscan__progress"
        role="status"
        data-test="scan-progress"
      >
        <el-progress
          type="line"
          :percentage="percentage"
          :show-text="false"
        />
        <span>{{ progressText }}</span>
      </div>

      <el-alert
        v-if="last && last.outcome === 'failed'"
        type="error"
        show-icon
        :closable="false"
        :title="t('dependencyScan.failed', { reason: last.error ?? '' })"
        data-test="scan-failed"
      />
      <el-alert
        v-if="last && last.outcome === 'cancelled'"
        type="info"
        show-icon
        :closable="false"
        :title="t('dependencyScan.wasCancelled', { by: last.cancelledBy ?? '' })"
        data-test="scan-was-cancelled"
      />

      <template v-if="result">
        <div
          class="dscan__status"
          data-test="scan-status"
        >
          <p
            class="dscan__summary"
            data-test="scan-summary"
          >
            {{
              t('dependencyScan.summary', {
                repositories: result.tree.nodes.length,
                edges: result.tree.edges.length,
              })
            }}
            <span
              v-if="last?.finishedAt"
              class="dscan__muted"
            >
              {{ t('dependencyScan.finished', { finished: dateTime(last.finishedAt) }) }}
            </span>
          </p>
          <p
            class="dscan__muted"
            data-test="scan-index"
          >
            {{ indexLine }}
          </p>
          <div class="dscan__bulk">
            <el-checkbox
              v-model="dependantsTransitive"
              :label="t('dependencyScan.dependantsTransitive')"
              data-test="scan-dependants-transitive"
            />
          </div>
          <div
            v-if="namespaceOptions.length > 0"
            class="dscan__bulk"
          >
            <el-select
              v-model="tickNs"
              class="dscan__bulk-pick"
              :clearable="false"
              :placeholder="t('dependencyScan.namespacePick')"
              :aria-label="t('dependencyScan.namespacePick')"
              data-test="scan-namespace"
            >
              <el-option
                v-for="opt in namespaceOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-button
              type="default"
              :disabled="!tickNs"
              data-test="scan-tick-namespace"
              @click="tickAll"
            >
              <AppIcon name="check-double" />
              {{ t('dependencyScan.tickNamespace') }}
            </el-button>
          </div>
        </div>
        <el-alert
          v-if="result.index.failed.length > 0 || result.index.listing !== 'ok'"
          type="warning"
          show-icon
          :closable="false"
          :title="
            result.index.failed.length > 0
              ? t('dependencyScan.indexGaps', { count: result.index.failed.length })
              : t('dependencyScan.listingFailed', { reason: result.index.listing })
          "
          data-test="scan-index-gaps"
        >
          <p
            v-if="result.index.failed.length > 0 && result.index.listing !== 'ok'"
            class="dscan__muted"
          >
            {{ t('dependencyScan.listingFailed', { reason: result.index.listing }) }}
          </p>
          <ul
            v-if="result.index.failed.length > 0"
            class="dscan__gaps"
          >
            <li
              v-for="f in result.index.failed.slice(0, 10)"
              :key="f.project"
            >
              <code>{{ f.project }}</code>
              <span class="dscan__muted">{{ f.reason }}</span>
            </li>
          </ul>
        </el-alert>
        <el-alert
          v-if="failedRoots.length > 0 && result.index.listing === 'ok'"
          type="warning"
          show-icon
          :closable="false"
          :title="
            t('dependencyScan.failedRoots', {
              roots: failedRoots.map((g) => `${g.group} (${g.reason})`).join(', '),
            })
          "
          data-test="scan-failed-roots"
        />
        <el-alert
          v-if="result.index.truncated"
          type="warning"
          show-icon
          :closable="false"
          :title="t('dependencyScan.indexTruncated')"
          data-test="scan-index-truncated"
        />
        <el-alert
          v-if="result.tree.truncated.depth || result.tree.truncated.nodes"
          type="info"
          show-icon
          :closable="false"
          :title="t('dependencyScan.truncated')"
        />

        <ul
          class="dscan__list"
          :aria-label="t('dependencyScan.listLabel')"
          data-test="scan-list"
        >
          <li
            v-for="row in listRows"
            :key="row.project"
            class="dscan__row"
            :class="{ 'is-picked': picked(row.project), 'is-nested': row.depth > 0 }"
            :style="{ '--dscan-indent': indent(row.depth) }"
            :data-repo="row.project"
          >
            <div class="dscan__head">
              <el-checkbox
                class="dscan__pick"
                :model-value="picked(row.project)"
                :disabled="row.memberRole !== undefined"
                data-test="pick"
                @update:model-value="(v: unknown) => pick(row.project, v)"
              >
                <!-- v-text: the formatter breaks the spans over lines, and a space between the
                     namespace and the name would read as part of the path. -->
                <code class="dscan__repo">
                  <span
                    v-if="row.path.namespace"
                    class="dscan__ns"
                    data-test="repo-namespace"
                    v-text="`${row.path.namespace}/`"
                  />
                  <span
                    data-test="repo-name"
                    v-text="row.path.name"
                  />
                </code>
              </el-checkbox>
              <el-tag
                v-if="row.root"
                size="small"
                type="primary"
                effect="dark"
              >
                {{ t('dependencyScan.root') }}
              </el-tag>
              <el-tag
                v-if="row.memberRole"
                size="small"
                type="info"
              >
                {{
                  row.memberRole === 'write'
                    ? t('dependencyScan.inProjectWrite')
                    : t('dependencyScan.inProjectRead')
                }}
              </el-tag>
              <el-tag
                v-if="row.node.outcome !== 'ok'"
                size="small"
                type="danger"
              >
                {{ t('dependencyScan.unreadable', { reason: row.node.outcome }) }}
              </el-tag>
              <!-- The accessible name starts with the visible text (WCAG 2.5.3) and adds the row. -->
              <el-button
                v-if="row.dependants.length > 0"
                link
                type="primary"
                :aria-label="
                  t('dependencyScan.tickDependantsOf', {
                    count: row.dependants.length,
                    repo: row.project,
                  })
                "
                :title="row.dependants.join(', ')"
                data-test="tick-dependants"
                @click="tickDependantsOf(row.project)"
              >
                <AppIcon name="sitemap" />
                {{ t('dependencyScan.tickDependants', { count: row.dependants.length }) }}
              </el-button>
              <span
                v-if="picked(row.project)"
                class="dscan__role"
              >
                <el-radio-group
                  :model-value="selection[row.project.toLowerCase()]"
                  size="small"
                  :aria-label="t('dependencyScan.roleOf', { repo: row.project })"
                  :data-test="`role-${row.project}`"
                  @update:model-value="(v: unknown) => setRole(row.project, v)"
                >
                  <el-radio-button
                    v-for="opt in roleOptions"
                    :key="opt.value"
                    :value="opt.value"
                  >
                    {{ opt.label }}
                  </el-radio-button>
                </el-radio-group>
              </span>
            </div>
            <p class="dscan__meta">
              <span v-if="row.root">
                {{
                  row.root.refFrom === 'line'
                    ? t('dependencyScan.rootAtLine', { ref: row.root.ref ?? '' })
                    : t('dependencyScan.rootAtDefault', { ref: row.root.ref ?? '' })
                }}
              </span>
              <span
                v-for="e in row.incoming"
                :key="e.kind"
                class="dscan__edge"
              >
                <span class="dscan__kind">{{ kindLabel(e.kind) }}</span>
                <code>{{ e.evidence[0]?.coordinate ?? '' }}</code>
                <span>{{ t('dependencyScan.inFile', { path: e.evidence[0]?.path ?? '' }) }}</span>
              </span>
              <span v-if="row.alsoUsedBy.length > 0">
                {{ t('dependencyScan.alsoUsedBy', { repos: row.alsoUsedBy.join(', ') }) }}
              </span>
              <span v-if="!row.node.expanded">{{ t('dependencyScan.notFollowed') }}</span>
            </p>
            <details
              v-if="row.externals.length > 0"
              class="dscan__externals"
              data-test="externals"
            >
              <summary>
                {{
                  t('dependencyScan.externals', {
                    count: `${row.externals.length}${row.externalsMore ? '+' : ''}`,
                  })
                }}
              </summary>
              <ul>
                <li
                  v-for="(x, i) in row.externals"
                  :key="i"
                >
                  <code>{{ x.coordinate }}</code>
                  {{ x.version ?? '' }}
                </li>
              </ul>
            </details>
          </li>
        </ul>

        <el-alert
          v-if="refused.length > 0"
          type="warning"
          show-icon
          :closable="false"
          :title="t('dependencyScan.refused')"
          data-test="scan-refused"
        >
          <ul class="dscan__gaps">
            <li
              v-for="n in refused"
              :key="n.repo"
            >
              <code>{{ n.repo }}</code>
              <span class="dscan__muted">
                {{ (n.errors ?? []).map((e) => e.reason).join('; ') }}
              </span>
            </li>
          </ul>
        </el-alert>

        <footer
          class="dscan__footer"
          data-test="scan-footer"
        >
          <el-checkbox
            v-model="saveEdges"
            :label="t('dependencyScan.saveEdges', { count: candidateEdges.length })"
            data-test="scan-save-edges"
          />
          <span class="dscan__muted">
            {{ t('dependencyScan.selection', { repositories: nodes.length, edges: edges.length }) }}
          </span>
          <el-button
            type="primary"
            :loading="saving"
            :disabled="nodes.length === 0 && edges.length === 0"
            data-test="scan-save"
            @click="save"
          >
            <AppIcon name="save" />
            {{ t('dependencyScan.save') }}
          </el-button>
        </footer>
      </template>

      <p
        v-else-if="!scan.runningHere && !last"
        class="dscan__muted"
        data-test="scan-empty"
      >
        {{ emptyText }}
      </p>
    </div>
  </el-dialog>
</template>

<style scoped>
  /* Placed in a header row beside other actions: it keeps to the actions' side. */
  .dscan-open {
    margin-left: auto;
  }

  /* Ui's body text is 20px; the dialog is a working surface and reads at 14px. */
  .dscan {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    padding: var(--spacing-lg-minus) 0 var(--spacing-sm-plus);
    font-size: var(--font-size-mini);
    line-height: var(--line-height-base);
    color: var(--el-text-color-regular);
  }

  .dscan p {
    margin: 0;
  }

  .dscan__lead {
    max-width: 70ch;
    color: var(--el-text-color-secondary);
  }

  /* The controls (line, start or cancel) stack in a narrow column on the left, the start
     repositories fill the rest: a set of any size grows downwards without dragging the controls
     to its bottom edge. Narrow, everything stacks in one column, the button above the set so it
     stays in reach however long the set is. */
  .dscan__request {
    display: grid;
    grid-template-areas:
      'line roots'
      'actions roots';
    grid-template-rows: auto 1fr;
    grid-template-columns: 11rem minmax(0, 1fr);
    align-items: start;
    gap: var(--spacing-md) var(--spacing-lg);
    padding: var(--spacing-md);
    border-radius: var(--radius-md);
    background: var(--el-fill-color-light);
  }

  @media (max-width: 40rem) {
    .dscan__request {
      grid-template-areas: 'line' 'actions' 'roots';
      grid-template-rows: none;
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .dscan__field {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
  }

  .dscan__field--line {
    grid-area: line;
  }

  .dscan__field--roots {
    grid-area: roots;
  }

  /* The start repositories in even columns, named like the rows of the list below; a long path
     wraps inside its column instead of pushing its neighbours. Ui's container is a flex row
     that would otherwise size the group to its content, a single column. */
  .dscan__field--roots :deep(.el-checkbox-group) {
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
    gap: var(--spacing-xxs) var(--spacing-md);
  }

  .dscan__field--roots :deep(.el-checkbox) {
    min-width: 0;
    height: auto;
    margin-right: 0;
  }

  .dscan__field--roots :deep(.el-checkbox__label) {
    font-family: var(--wb-font-mono);
    font-size: var(--font-size-mini);
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .dscan__label {
    font-size: var(--font-size-micro);
    font-weight: 600;
    color: var(--el-text-color-secondary);
  }

  .dscan__actions {
    grid-area: actions;
  }

  .dscan__progress {
    display: grid;
    gap: var(--spacing-xs);
  }

  /* The status line and the save bar stay in view while the body scrolls: sticky to its top and
     bottom edge, on the dialog's own surface, reaching across the body's side padding. Above the
     rows' own layers (a row is positioned for its guide line). */
  .dscan__status,
  .dscan__footer {
    position: sticky;
    z-index: 2;
    margin-inline: calc(-1 * var(--spacing-lg-minus));
    padding: var(--spacing-sm) var(--spacing-lg-minus);
    background: var(--el-bg-color);
  }

  .dscan__status {
    top: 0;
    display: grid;
    gap: var(--spacing-xxs);
    border-bottom: 1px solid var(--el-border-color-lighter);
  }

  /* The namespace tick: a picker and its button on one line under the summary. */
  .dscan__bulk {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs) var(--spacing-sm);
    padding-top: var(--spacing-xs);
  }

  .dscan__bulk-pick {
    flex: 0 1 18rem;
    min-width: 0;
  }

  .dscan__summary {
    font-size: var(--font-size-extra-small);
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .dscan__summary .dscan__muted {
    margin-left: var(--spacing-sm);
    font-weight: 400;
  }

  .dscan__gaps {
    margin: var(--spacing-xs) 0 0;
    padding-left: var(--spacing-lg);
  }

  .dscan__gaps li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
  }

  /* The list is the dialog's one dense surface: a row per repository, nested under the one that led
     to it, its evidence on a second line. It has no height of its own: the dialog body scrolls. */
  .dscan__list {
    margin: 0;
    padding: var(--spacing-xs) 0;
    list-style: none;
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--radius-md);
  }

  .dscan__row {
    position: relative;
    display: grid;
    gap: var(--spacing-xxs);
    padding: var(--spacing-sm) var(--spacing-md) var(--spacing-sm)
      calc(var(--spacing-md) + var(--dscan-indent, 0px));
  }

  .dscan__row + .dscan__row {
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .dscan__row:hover {
    background: var(--wb-menu-page-hover);
  }

  .dscan__row.is-picked {
    background: var(--wb-menu-current-bg);
  }

  /* A nested row hangs off a short guide, so the chain of repositories reads at a glance. */
  .dscan__row.is-nested::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 50%;
    left: calc(var(--spacing-md) + var(--dscan-indent) - 1rem);
    width: 0.6rem;
    border-bottom: 1px solid var(--el-border-color);
    border-left: 1px solid var(--el-border-color);
    border-bottom-left-radius: var(--radius-sm);
  }

  .dscan__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .dscan__pick {
    min-width: 0;
    margin-right: 0;
  }

  .dscan__repo {
    font-family: var(--wb-font-mono);
    font-size: var(--font-size-mini);
    color: var(--el-text-color-primary);
    overflow-wrap: anywhere;
  }

  .dscan__ns {
    color: var(--el-text-color-secondary);
  }

  .dscan__role {
    margin-left: auto;
  }

  /* The second line lines up with the name, past the checkbox. */
  .dscan__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs) var(--spacing-md);
    padding-left: 1.5rem;
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .dscan__meta:empty {
    display: none;
  }

  .dscan__edge {
    display: inline-flex;
    align-items: baseline;
    gap: var(--spacing-xs);
  }

  .dscan__kind {
    font-weight: 600;
    color: var(--el-text-color-regular);
  }

  .dscan__edge code {
    font-family: var(--wb-font-mono);
    overflow-wrap: anywhere;
  }

  /* Folded by default: external or unknown coordinates are no repository to pick, yet a house
     artifact the index missed must stay findable. Opened, it shows every item; the body scrolls. */
  .dscan__externals {
    padding-left: 1.5rem;
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .dscan__externals summary {
    width: fit-content;
    cursor: pointer;
  }

  .dscan__externals ul {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xxs) var(--spacing-md);
    margin: var(--spacing-xs) 0 0;
    padding: 0;
    list-style: none;
  }

  .dscan__externals code {
    font-family: var(--wb-font-mono);
    color: var(--el-text-color-regular);
  }

  .dscan__muted {
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .dscan__footer {
    bottom: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-md);
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .dscan__footer > :last-child {
    margin-left: auto;
  }
</style>
