<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRouter } from 'vue-router'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import type { AiReviewState, CiStatus, MrState, MrSummary } from '@/mr/contract'
  import { AI_REVIEW_STATES, MR_STATES } from '@/mr/contract'
  import { aiTag, ciTag, filterMrs, stateTag } from '@/mr/filters'
  import { useAuthStore } from '@/stores/auth'
  import { useMrStore } from '@/stores/mr'
  import { detach } from '@/utils/asyncGuard'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'

  // The MR management page (DESIGN-0004 §MR management page). A list with status / CI / AI-Contribution
  // badges + filters/search over the provider seam, and a detail panel (description · changed files ·
  // diff summary · AI review + human comments · the one bounded comment write · a GitLab out-link for
  // approve/merge, which stay native). GitLab is the system of record; this page is a thin reader +
  // commenter.

  const store = useMrStore()
  const auth = useAuthStore()
  const router = useRouter()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  // Fixed UI labels for the projected enums (translated; the raw enum value stays the data key).
  const stateLabels: Record<MrState, string> = {
    open: t('mr.stateOpen'),
    draft: t('mr.stateDraft'),
    merged: t('mr.stateMerged'),
    closed: t('mr.stateClosed'),
  }
  const ciLabels: Record<CiStatus, string> = {
    passed: t('mr.ciPassed'),
    failed: t('mr.ciFailed'),
    running: t('mr.ciRunning'),
    none: t('mr.ciNone'),
  }
  const aiLabels: Record<AiReviewState, string> = {
    human: t('mr.aiHuman'),
    'ai-review-done': t('mr.aiReviewDone'),
    'ai-auto': t('mr.aiAuto'),
    none: t('mr.aiNone'),
  }

  // ---- Filters (DESIGN-0004 §filters) ------------------------------------------------------------
  const query = ref('')
  const stateFilter = ref<MrState | ''>('')
  const ciFilter = ref<CiStatus | ''>('')
  const aiFilter = ref<AiReviewState | ''>('')

  const stateOptions = MR_STATES.map((s) => ({ label: stateLabels[s], value: s }))
  const ciOptions = (['passed', 'failed', 'running', 'none'] as CiStatus[]).map((c) => ({
    label: ciLabels[c],
    value: c,
  }))
  const aiOptions = AI_REVIEW_STATES.map((a) => ({ label: aiLabels[a], value: a }))

  const visible = computed(() =>
    filterMrs(store.mrs, {
      query: query.value,
      state: stateFilter.value || undefined,
      ci: ciFilter.value || undefined,
      aiReview: aiFilter.value || undefined,
    }),
  )

  // Bounded page size: the provider returns the whole list, so paging is client-side (the 0-based
  // `page` is UiList's own convention). A filter change goes back to the first page.
  const limit = 20
  const page = ref(0)
  watch([query, stateFilter, ciFilter, aiFilter], () => (page.value = 0))

  // UiList rows are typed `Record<string, unknown>`; our summaries satisfy it structurally.
  //
  // `mrKey` is carried on the row rather than derived by the table: `iid` is only unique WITHIN a
  // project (MrSummary carries both), so two projects' !7 collided under `row-key="iid"`, which
  // breaks Vue's list reconciliation and el-table's current-row tracking and highlights or selects
  // the wrong MR. UiList's `rowKey` prop is a field NAME (`rowKey?: string`), not a function, so
  // the composite has to exist as a field.
  const rows = computed(() =>
    visible.value
      .slice(page.value * limit, (page.value + 1) * limit)
      .map((mr) => ({ ...mr, mrKey: `${mr.project}:${mr.iid}` })),
  )

  // `webUrl` is provider data, and its scheme is checked before it becomes a link. `noopener`
  // governs what the OPENED page may do to this one; it says nothing about a `javascript:` or
  // `data:` URL, which does not become another page at all but runs in this origin, with this
  // session. Anything that is not http(s) gets no link.
  const gitlabUrl = computed(() => {
    const url = store.detail?.webUrl
    return url && /^https?:\/\//i.test(url) ? url : undefined
  })

  const columns = [
    { prop: 'iid', label: t('mr.colMr'), width: 80 },
    { prop: 'title', label: t('mr.colTitle'), template: 'title' },
    { prop: 'project', label: t('mr.colProject'), width: 130 },
    { prop: 'state', label: t('mr.colState'), template: 'state', width: 100 },
    { prop: 'ci', label: t('mr.colCi'), template: 'ci', width: 100 },
    { prop: 'aiReview', label: t('mr.colAi'), template: 'ai', width: 130 },
  ]

  function selectRow(row: Record<string, unknown>) {
    const mr = row as unknown as MrSummary
    // Same shape as the mount read: `select()` rethrows so an awaiting caller keeps the rejection,
    // and this row click is where that rejection stops.
    detach(store.select(mr.project, mr.iid))
  }

  // ---- Comment (the only mutation from the page — bounded `gitlab.mr.comment`) -------------------
  const commentText = ref('')

  async function sendComment() {
    const mr = store.detail
    const u = auth.currentUser
    // Enter/Ctrl+Enter can fire again before the first post settles: one write at a time.
    if (store.busy) return
    if (!mr || !u || !commentText.value.trim()) return
    try {
      await store.comment({
        project: mr.project,
        iid: mr.iid,
        author: u.username,
        body: commentText.value.trim(),
      })
      commentText.value = ''
      ElMessage.success(t('mr.commentPosted'))
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('mr.commentFailed'))
    }
  }

  // The diff-summary totals (per-file additions/deletions rolled up).
  const diffTotals = computed(() => {
    const files = store.detail?.changedFiles ?? []
    return files.reduce(
      (acc, f) => ({
        files: acc.files + 1,
        add: acc.add + f.additions,
        del: acc.del + f.deletions,
      }),
      { files: 0, add: 0, del: 0 },
    )
  })

  // `store.load()` records its message on the store and rethrows; nothing awaits this, so the
  // rejection would otherwise be unhandled. The alert in the template is where it shows.
  function reload() {
    detach(store.load())
  }

  onMounted(reload)
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader :title="$t('mr.pageTitle')" />
    </template>

    <!-- A failed read, as distinct from "no token" below: the list keeps whatever it last held,
         so without this the page showed a stale list with nothing saying it was stale. -->
    <LoadErrorAlert
      v-if="store.error"
      data-test="mr-error"
      :title="$t('common.loadFailed')"
      :detail="store.error"
      style="margin-bottom: 1rem"
      @retry="reload"
    />

    <!-- No GitLab token for the signed-in user: read nothing, point them at Settings. -->
    <el-empty
      v-if="!store.configured && !store.loading"
      data-test="mr-unconfigured"
      :description="$t('mr.notConfigured')"
    >
      <template #image>
        <AppIcon
          name="info"
          class="empty-icon"
        />
      </template>
      <el-button
        type="primary"
        data-test="mr-configure"
        @click="router.push('/settings')"
      >
        {{ $t('mr.configureLink') }}
      </el-button>
    </el-empty>

    <div
      v-else
      class="mr-layout"
    >
      <!-- List + filters -->
      <WorkTable
        :columns="columns"
        :data="rows"
        :loading="store.loading"
        row-key="mrKey"
        :title="$t('mr.listTitle')"
        :show-search="false"
        :total="visible.length"
        :page="page"
        :limit="limit"
        show-pagination
        highlight-current-row
        :show-filter-select="false"
        @page-change="({ page: p }) => (page = p)"
        @current-change="selectRow"
      >
        <template #toolbar-left>
          <el-input
            v-model="query"
            :placeholder="$t('mr.searchPlaceholder')"
            clearable
            style="width: 240px"
          />
          <el-select
            v-model="stateFilter"
            clearable
            :placeholder="$t('mr.filterStatePlaceholder')"
            style="width: 110px"
            :filterable="false"
          >
            <el-option
              v-for="opt in stateOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-select
            v-model="ciFilter"
            clearable
            :placeholder="$t('mr.filterCiPlaceholder')"
            style="width: 110px"
            :filterable="false"
          >
            <el-option
              v-for="opt in ciOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-select
            v-model="aiFilter"
            clearable
            :placeholder="$t('mr.filterAiPlaceholder')"
            style="width: 150px"
            :filterable="false"
          >
            <el-option
              v-for="opt in aiOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </template>

        <template #title="{ row }">
          <span class="mr-title">{{ (row as unknown as MrSummary).title }}</span>
          <el-tag
            v-if="(row as unknown as MrSummary).sensitive"
            size="small"
            type="danger"
          >
            {{ $t('mr.sensitive') }}
          </el-tag>
        </template>
        <template #state="{ row }">
          <el-tag :type="stateTag((row as unknown as MrSummary).state) || undefined">
            {{ stateLabels[(row as unknown as MrSummary).state] }}
          </el-tag>
        </template>
        <template #ci="{ row }">
          <el-tag :type="ciTag((row as unknown as MrSummary).ci) || undefined">
            {{ ciLabels[(row as unknown as MrSummary).ci] }}
          </el-tag>
        </template>
        <template #ai="{ row }">
          <el-tag :type="aiTag((row as unknown as MrSummary).aiReview) || undefined">
            {{ aiLabels[(row as unknown as MrSummary).aiReview] }}
          </el-tag>
        </template>
      </WorkTable>

      <!-- Detail -->
      <el-card
        v-if="store.detail"
        :header="store.detail.title"
        class="detail"
      >
        <template #header-extra>
          <span class="muted">!{{ store.detail.iid }}</span>
        </template>
        <div class="detail__meta">
          <el-tag :type="stateTag(store.detail.state) || undefined">
            {{ stateLabels[store.detail.state] }}
          </el-tag>
          <el-tag :type="ciTag(store.detail.ci) || undefined">
            {{ $t('mr.ciStatus', { status: ciLabels[store.detail.ci] }) }}
          </el-tag>
          <el-tag :type="aiTag(store.detail.aiReview) || undefined">
            {{ aiLabels[store.detail.aiReview] }}
          </el-tag>
          <el-tag
            v-if="store.detail.sensitive"
            type="danger"
            size="small"
          >
            {{ $t('mr.sensitive') }}
          </el-tag>
          <span class="muted">{{ store.detail.author }}, {{ store.detail.project }}</span>
        </div>

        <p class="detail__desc">
          {{ store.detail.description }}
        </p>
        <div class="muted branch">
          {{ store.detail.sourceBranch }} → {{ store.detail.targetBranch }}
        </div>

        <!-- Approve / merge stay GitLab-native (bounded-write ceiling excludes them) -->
        <div class="detail__actions">
          <el-link
            v-if="gitlabUrl"
            :href="gitlabUrl"
            target="_blank"
            rel="noopener"
            data-test="mr-gitlab-link"
          >
            {{ $t('mr.approveMergeInGitlab') }}
          </el-link>
          <span class="muted">{{ $t('mr.approveMergeHint') }}</span>
        </div>

        <!-- Diff summary -->
        <h4 class="detail__h">
          {{
            $t('mr.changedFiles', {
              files: diffTotals.files,
              add: diffTotals.add,
              del: diffTotals.del,
            })
          }}
        </h4>
        <ul class="files">
          <li
            v-for="f in store.detail.changedFiles"
            :key="f.path"
          >
            <code>{{ f.path }}</code>
            <span class="add">+{{ f.additions }}</span>
            <span class="del">-{{ f.deletions }}</span>
          </li>
        </ul>

        <!-- AI review + human comments (mock | real seam: the review is read, not rebuilt) -->
        <h4 class="detail__h">{{ $t('mr.reviewAndComments') }}</h4>
        <el-empty
          v-if="!store.detail.comments.length"
          :description="$t('mr.noReviewYet')"
        >
          <template #image>
            <AppIcon
              name="info"
              class="empty-icon"
            />
          </template>
        </el-empty>
        <ul
          v-else
          class="comments"
        >
          <li
            v-for="c in store.detail.comments"
            :key="`${c.at}|${c.author}|${c.body}`"
            class="comment"
            :class="{ 'comment--ai': c.source === 'ai-review' }"
          >
            <span class="comment__head">
              <strong>{{ c.author }}</strong>
              <span class="muted">{{ dateTime(c.at) }}</span>
              <el-tag
                v-if="c.source === 'ai-review'"
                size="small"
                :type="c.escalated ? 'danger' : 'success'"
              >
                {{ c.escalated ? $t('mr.aiEscalated') : $t('mr.aiReview') }}
              </el-tag>
            </span>
            <pre class="comment__body">{{ c.body }}</pre>
          </li>
        </ul>

        <el-form-item
          :label="$t('mr.addComment')"
          class="comment-form"
        >
          <el-input
            v-model="commentText"
            type="textarea"
            :rows="3"
            :placeholder="$t('mr.addCommentPlaceholder')"
            data-test="mr-comment-input"
            @keydown.ctrl.enter.prevent="sendComment"
            @keydown.meta.enter.prevent="sendComment"
          />
        </el-form-item>
        <div class="row">
          <span class="muted">{{ $t('mr.commentShortcut') }}</span>
          <el-button
            type="primary"
            data-test="mr-comment-send"
            :loading="store.busy"
            :disabled="!commentText.trim()"
            @click="sendComment"
          >
            <AppIcon name="paper-plane" />
            {{ $t('mr.commentButton') }}
          </el-button>
        </div>
      </el-card>
      <el-card
        v-else
        class="detail"
      >
        <el-empty :description="$t('mr.selectMrHint')">
          <template #image>
            <AppIcon
              name="info"
              class="empty-icon"
            />
          </template>
        </el-empty>
      </el-card>
    </div>
  </AppPage>
</template>

<style scoped>
  /* UiEmpty draws a small inline info glyph, not the library's 160px illustration. */
  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-empty__image) {
    width: 24px;
    height: 24px;
  }

  .mr-layout {
    display: grid;
    gap: 1rem;
    align-items: start;
    height: 100%;
  }

  .mr-title {
    margin-right: 0.4rem;
  }

  .detail__meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin-bottom: 0.6rem;
  }

  .detail__desc {
    margin: 0.25rem 0;
    font-size: 0.92rem;
  }

  .branch {
    font-family: monospace;
    font-size: 0.8rem;
    margin-bottom: 0.6rem;
  }

  .detail__actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .detail__h {
    margin: 1rem 0 0.4rem;
    font-size: 0.92rem;
  }

  .files,
  .comments {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .files {
    max-height: 14rem;
    overflow-y: auto;
  }

  .files li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
  }

  .add {
    color: var(--el-color-success);
  }

  .del {
    color: var(--el-color-danger);
  }

  .comment {
    padding: 0.4rem 0.5rem;
    border-radius: var(--el-border-radius-base);
    background: var(--el-fill-color-light);
  }

  .comment--ai {
    border-left: 3px solid var(--el-color-primary);
  }

  .comment__head {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.82rem;
  }

  .comment__body {
    margin: 0.25rem 0 0;
    font-size: 0.85rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: inherit;
  }

  .row {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    justify-content: space-between;
  }
</style>
