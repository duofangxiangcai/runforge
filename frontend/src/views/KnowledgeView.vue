<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, nextTick, onMounted, ref, watch } from 'vue'
  import KbAssistantPanel from '@/kb/components/KbAssistantPanel.vue'
  import KbDegradedNotice from '@/components/KbDegradedNotice.vue'
  import KbDocRenderer from '@/components/KbDocRenderer.vue'
  import { LANGS, type Lang, type SourceKind, type TreeNode } from '@/kb/contract'
  import { useKbStore } from '@/stores/kb'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'

  // The Knowledge reader (DESIGN-0003 §Reader) — a thin projection over the KnowledgeBase contract:
  // a browse tree (left), multi-select language columns (right; non-source languages are lazily
  // AI-translated and cached server-side), a search box, the refresh button and the floating AI
  // assistant. Source-, scope-, language-agnostic by construction.
  const kb = useKbStore()
  const { time, dateTime } = useTimeFormat()
  const { t } = useI18n()

  // Known source kinds read as words; an unknown kind (SourceKind is open) falls back to its id.
  function sourceLabel(kind: string): string {
    const key = `knowledge.sourceKinds.${kind}`
    const text = t(key)
    return text === key ? kind : text
  }

  function stamp(iso?: string): string {
    return iso ? dateTime(iso) : ''
  }

  const LANG_LABEL: Record<Lang, string> = {
    de: 'DE',
    en: 'EN',
    // The language's own name; written as escapes so the source stays ASCII.
    zh: '\u4e2d\u6587',
  }

  // Scope (source) filter — the generality-of-scope axis as a simple multi-select. Empty = all.
  const selectedSources = ref<SourceKind[]>([])
  const sourceOptions = computed(() =>
    kb.tree.map((node) => ({ label: sourceLabel(node.source), value: node.source })),
  )

  function labelFor(title: Record<Lang, string>): string {
    return title.en || title[LANGS.find((l) => title[l]) ?? 'en'] || '—'
  }

  // The UiTree data: the multi-source, multi-level folder tree the BFF returns, filtered by the
  // scope selector and labelled in the display language. Recurses to whatever depth a source's own
  // structure has (repo directories, helpdesk categories); only `document` nodes are leaves.
  const treeData = computed<TreeRow[]>(() =>
    kb.tree
      .filter(
        (node) => !selectedSources.value.length || selectedSources.value.includes(node.source),
      )
      .map(toTreeRow),
  )

  function toTreeRow(node: TreeNode): TreeRow {
    return {
      key: node.key,
      label: labelFor(node.title),
      documentId: node.documentId,
      isLeaf: node.type === 'document',
      children: node.children?.map(toTreeRow),
    }
  }

  const query = ref('')

  // The columns to render for the open document (source language + every selected language).
  const columns = computed<Lang[]>(() => kb.columns)

  interface TreeRow {
    key: string
    label: string
    documentId?: string
    isLeaf: boolean
    children?: TreeRow[]
  }

  // UiTree passes node-click through to the tree, which also fires it for Enter on the focused
  // node, so the tree is keyboard-operable without a click handler on our own markup.
  async function onNodeClick(row: TreeRow) {
    if (row.documentId) {
      kb.results = null
      await kb.openDocument(row.documentId)
    }
  }

  async function onSearch(text: string) {
    query.value = text
    await kb.runSearch(text)
  }

  async function openHit(documentId: string) {
    kb.results = null
    await kb.openDocument(documentId)
  }

  const showAssistant = ref(false)

  // Resizable tree column (UiSplitter): clamped to [MIN, MAX] and never letting the content pane
  // get narrower than CONTENT_MIN (so the max grows/shrinks with the viewport). The splitter clamps a
  // drag through the panels' min/max; the keyboard handle below clamps the same way.
  const TREE_MIN = 200
  const TREE_MAX = 600
  const CONTENT_MIN = 360
  const RESIZE_STEP = 16
  const treeWidth = ref(280)
  const kbBody = ref<HTMLElement | null>(null)

  function maxTreeWidth(): number {
    const available = kbBody.value?.clientWidth ?? Number.POSITIVE_INFINITY
    return Math.max(TREE_MIN, Math.min(TREE_MAX, available - CONTENT_MIN))
  }

  function onResizerKey(event: KeyboardEvent) {
    const next: Record<string, number> = {
      ArrowLeft: treeWidth.value - RESIZE_STEP,
      ArrowRight: treeWidth.value + RESIZE_STEP,
      Home: TREE_MIN,
      End: maxTreeWidth(),
    }
    if (!(event.key in next)) {
      return
    }
    event.preventDefault()
    treeWidth.value = Math.max(TREE_MIN, Math.min(maxTreeWidth(), next[event.key]))
  }

  // Once the status poll has given up, the kept "running" is stale: the button is enabled again so a
  // click can start the poll anew (a refresh that is still in flight merges the click).
  const refreshBusy = computed(
    () =>
      !kb.refreshPollStopped && (kb.refresh?.state === 'running' || kb.refresh?.state === 'queued'),
  )

  // Retry whatever failed last: the search the reader ran, else the tree.
  function retry() {
    if (kb.tree.length && query.value.trim()) {
      void onSearch(query.value)
    } else {
      void kb.loadTree()
    }
  }

  const treeEmpty = computed(() => !kb.treeLoading && !kb.error && !kb.tree.length)

  const resultsLabel = computed(() => {
    if (!kb.results) return ''
    const count = kb.results.chunks.length
    const key = count === 1 ? 'knowledge.resultsForOne' : 'knowledge.resultsFor'
    return t(key, { count, query: query.value })
  })

  onMounted(() => kb.loadTree())

  // The tree data arrives after the first render, and the tree gives every node tabindex -1 unless
  // one was current when it rendered. So no node was a tab stop and the keyboard could not enter the
  // tree. Make the first node tabbable once data is in; the tree's own arrow-key handling moves the
  // tab stop from there.
  watch(
    treeData,
    async () => {
      await nextTick()
      const items = kbBody.value?.querySelectorAll<HTMLElement>('.kb-tree [role="treeitem"]')
      if (items?.length && ![...items].some((el) => el.tabIndex === 0)) items[0].tabIndex = 0
    },
    { flush: 'post' },
  )
</script>

<template>
  <AppPage
    overflow="hidden"
    class="kb-page"
    :loading="kb.treeLoading"
  >
    <template #header>
      <div class="kb-head">
        <PageHeader :title="$t('knowledge.title')">
          <template #actions>
            <el-button
              type="primary"
              :disabled="refreshBusy"
              :loading="refreshBusy"
              @click="kb.refreshNow()"
            >
              <AppIcon name="sync" />
              {{ refreshBusy ? $t('knowledge.refreshing') : $t('knowledge.refresh') }}
            </el-button>
            <el-button
              type="primary"
              @click="showAssistant = !showAssistant"
            >
              <AppIcon name="robot" />
              {{ $t('knowledge.assistant') }}
            </el-button>
          </template>
        </PageHeader>
        <div class="kb-toolbar">
          <el-select
            v-model="selectedSources"
            class="kb-toolbar__scope"
            multiple
            clearable
            :aria-label="$t('knowledge.allSources')"
            :placeholder="$t('knowledge.allSources')"
          >
            <el-option
              v-for="opt in sourceOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <fieldset
            class="kb-langs"
            :aria-label="$t('knowledge.languages')"
          >
            <el-button
              v-for="lang in LANGS"
              :key="lang"
              :type="
                (kb.current && lang === kb.current.sourceLang) || kb.selectedLangs.includes(lang)
                  ? 'primary'
                  : undefined
              "
              :aria-pressed="
                (!!kb.current && lang === kb.current.sourceLang) || kb.selectedLangs.includes(lang)
              "
              :disabled="!!kb.current && lang === kb.current.sourceLang"
              :loading="kb.translations[lang]?.loading"
              @click="kb.toggleLang(lang)"
            >
              {{ LANG_LABEL[lang] }}
            </el-button>
          </fieldset>
          <div class="kb-toolbar__search">
            <el-input
              v-model="query"
              :placeholder="$t('knowledge.searchPlaceholder')"
              :disabled="kb.searching"
              @keyup.enter="onSearch(query)"
            />
            <el-button
              type="primary"
              :aria-label="$t('knowledge.searchPlaceholder')"
              :disabled="kb.searching"
              @click="onSearch(query)"
            >
              <AppIcon name="search" />
            </el-button>
          </div>
        </div>
        <p
          v-if="kb.refresh"
          class="kb-status muted"
        >
          <span v-if="kb.refresh.asOf">
            {{ $t('knowledge.asOf', { date: stamp(kb.refresh.asOf) }) }}
          </span>
          <span v-if="kb.refresh.state === 'running' && kb.refresh.startedAt">
            {{ $t('knowledge.refreshStarted', { time: time(kb.refresh.startedAt ?? '') }) }}
          </span>
          <span v-else-if="kb.refresh.lastError">{{ $t('knowledge.refreshFailed') }}</span>
          <span v-else-if="kb.refresh.finishedAt">
            {{ $t('knowledge.refreshDone', { time: time(kb.refresh.finishedAt ?? '') }) }}
          </span>
          <span v-if="kb.refreshMerged">{{ $t('knowledge.refreshMergedNote') }}</span>
          <span v-if="kb.refreshPollStopped">{{ $t('knowledge.refreshPollStopped') }}</span>
        </p>
      </div>
    </template>

    <div
      ref="kbBody"
      class="kb-body"
      :style="{ '--kb-tree-w': treeWidth + 'px' }"
    >
      <div class="kb-split">
        <div>
          <aside class="kb-tree">
            <el-empty
              v-if="treeEmpty"
              :description="$t('knowledge.emptyTree')"
            />
            <el-tree
              v-else
              :data="treeData"
              node-key="key"
              label-key="label"
              is-leaf-key="isLeaf"
              :indent="16"
              default-expand-all
              @node-click="onNodeClick"
            >
              <template #default="{ node, data }">
                <span
                  class="kb-node"
                  :class="{
                    'is-group': !data.documentId,
                    'is-doc': data.documentId,
                    'is-active': data.key === kb.current?.id,
                  }"
                >
                  <AppIcon
                    class="kb-node__icon"
                    :name="data.documentId ? 'file-alt' : node.expanded ? 'folder-open' : 'folder'"
                  />
                  <span class="kb-node__label">{{ data.label }}</span>
                </span>
              </template>
            </el-tree>
          </aside>
        </div>
        <div :min="CONTENT_MIN">
          <section class="kb-main">
            <!-- OUTSIDE the searching/results/document v-if chain below, deliberately. `kb.error` is set
                 by six store actions and until now was rendered by none of them. The worst render is not
                 "no feedback": `runSearch` assigns `query` before awaiting, so a failed search used to
                 leave the previous query's hits under a header naming the new one. The store now nulls
                 those results, and this alert is what says why the pane went empty — an empty pane with no
                 explanation is the same unavailable-read-as-absent shape the degraded caveat exists for.
                 Being outside the chain also means a stale document stays readable while the error shows,
                 which is the state that most needs the caveat. -->
            <LoadErrorAlert
              v-if="kb.error"
              class="kb-error"
              :title="$t('knowledge.requestFailedTitle')"
              :detail="kb.error"
              @retry="retry"
            />
            <p
              v-if="kb.error"
              class="muted"
            >
              {{ $t('knowledge.requestFailedHint') }}
            </p>

            <div
              v-if="kb.searching"
              class="kb-loading"
            >
              <AppIcon
                name="spinner"
                spin
              />
              {{ $t('knowledge.searching') }}
            </div>

            <div
              v-else-if="kb.loadingDoc"
              class="kb-loading"
            >
              <AppIcon
                name="spinner"
                spin
              />
              {{ $t('knowledge.loadingDocument') }}
            </div>

            <!-- Search results take over the main pane until a result (or tree node) is opened. -->
            <div v-else-if="kb.results">
              <!-- Above the count, not beside the list: the count is itself the misleading claim. "0
                   result(s)" and a short list are both read as "the knowledge base doesn't have it", and a
                   reader who has already drawn that conclusion has stopped reading. So the caveat sits
                   outside the empty/non-empty branch — a partial result is untrustworthy too. -->
              <KbDegradedNotice
                v-if="kb.results.degraded"
                :reason="kb.results.degraded.reason"
              />
              <div class="kb-results__head">
                {{ resultsLabel }}
                <span
                  v-if="kb.results.asOf"
                  class="kb-asof"
                >
                  {{ $t('knowledge.asOf', { date: stamp(kb.results.asOf) }) }}
                </span>
              </div>
              <!-- "No matching sections" is a claim about the knowledge base. When the retrieval was
                   degraded we did not learn that, so we must not say it. -->
              <el-empty
                v-if="!kb.results.chunks.length"
                :description="
                  kb.results.degraded
                    ? $t('knowledge.noMatchingSectionsDegraded')
                    : $t('knowledge.noMatchingSections')
                "
              />
              <ul
                v-else
                class="kb-results"
              >
                <li
                  v-for="hit in kb.results.chunks"
                  :key="hit.ref.documentId + hit.ref.anchor"
                >
                  <button
                    type="button"
                    class="kb-result"
                    @click="openHit(hit.ref.documentId)"
                  >
                    <span class="kb-result__title">
                      {{ hit.title }}
                      <el-tag size="small">
                        {{ sourceLabel(hit.source) }}
                      </el-tag>
                    </span>
                    <span class="kb-result__snippet">
                      {{ hit.snippet }}
                    </span>
                  </button>
                </li>
              </ul>
            </div>

            <div
              v-else-if="kb.current"
              class="kb-columns"
              :class="{ 'is-compare': columns.length > 1 }"
            >
              <article
                v-for="lang in columns"
                :key="lang"
                class="kb-column"
              >
                <header class="kb-column__head">
                  <h3>{{ kb.current.title[lang] || kb.current.title[kb.current.sourceLang] }}</h3>
                  <el-tag
                    :type="
                      kb.current.translations[lang] === 'authoritative' ? 'success' : 'warning'
                    "
                    size="small"
                    :title="kb.translations[lang]?.model"
                  >
                    {{ lang.toUpperCase() }} ·
                    {{
                      kb.current.translations[lang] === 'authoritative'
                        ? $t('knowledge.authoritativeSource')
                        : $t('knowledge.aiTranslation')
                    }}
                  </el-tag>
                </header>
                <div
                  v-if="!kb.current.body[lang] && kb.translations[lang]?.loading"
                  class="kb-translating"
                >
                  {{ $t('knowledge.translating') }}
                </div>
                <div
                  v-else-if="!kb.current.body[lang] && kb.translations[lang]?.unavailable"
                  class="kb-translating"
                >
                  {{ $t('knowledge.translationUnavailable') }}
                </div>
                <div
                  v-else-if="!kb.current.body[lang] && kb.translations[lang]?.error"
                  class="kb-translating kb-translating--failed"
                  role="alert"
                >
                  {{ $t('knowledge.translationFailed') }}
                  <span class="muted">{{ kb.translations[lang]?.error }}</span>
                </div>
                <KbDocRenderer
                  v-else
                  :body="
                    kb.current.body[lang] ??
                    kb.translations[lang]?.body ??
                    kb.current.body[kb.current.sourceLang] ??
                    ''
                  "
                />
              </article>
            </div>

            <el-empty
              v-else-if="!kb.error"
              :description="$t('knowledge.selectDocument')"
            />
          </section>
        </div>
      </div>

      <!-- The splitter's bar is drag-only (el-splitter has no keyboard support), so this separator
           is the keyboard handle: invisible until focused, then drawn over the bar. -->
      <div
        class="kb-resizer"
        role="separator"
        aria-orientation="vertical"
        tabindex="0"
        :aria-label="$t('knowledge.resizeTree')"
        :title="$t('knowledge.resizeTree')"
        :aria-valuenow="Math.round(treeWidth)"
        :aria-valuemin="TREE_MIN"
        :aria-valuemax="TREE_MAX"
        @keydown="onResizerKey"
      />
    </div>

    <KbAssistantPanel
      v-if="showAssistant"
      @close="showAssistant = false"
    />
  </AppPage>
</template>

<style scoped>
  .kb-head {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    width: 100%;
  }

  .kb-toolbar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .kb-toolbar__scope {
    min-width: 180px;
  }

  .kb-toolbar__search {
    display: flex;
    flex: 1;
    gap: 0.5rem;
    min-width: 220px;
  }

  .kb-toolbar__search .el-input {
    flex: 1 1 auto;
    min-width: 0;
  }

  /* UiSearch owned a blue search button; the migrated el-input does not. It now stands beside the
     field as its own pill, rather than being welded to the field's right edge. */
  .kb-toolbar__search .el-button {
    flex: 0 0 auto;
    border-radius: var(--radius-pill);
  }

  .kb-status {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.5rem;
    margin: 0;
  }

  .kb-langs {
    display: flex;
    gap: 0.25rem;
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }

  .kb-translating {
    padding: 1rem 0;
    font-style: italic;
    font-size: 0.9rem;
    color: var(--el-text-color-secondary, #9ca3af);
  }

  .kb-translating--failed {
    font-style: normal;
    color: var(--el-color-danger);
  }

  .kb-loading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 2rem 0;
    justify-content: center;
    font-size: 0.9rem;
    color: var(--el-text-color-secondary, #9ca3af);
  }

  /* UiPage (overflow="hidden") bounds its container height but lays it out as a block, so the
     body slot grows to content and nothing scrolls. Make the container a flex column (via the
     kb-page class on the UiPage root) and let the body slot fill the remaining height below the
     fixed header — then the two panes below can each own their scrollbar. */
  .kb-page {
    display: flex;
    flex-direction: column;
  }

  :deep(.app-page__body) {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }

  .kb-body {
    position: relative;
    height: 100%;
    min-height: 0;
  }

  /* UiSplitter gave the tree a fixed column and drew a divider. Plain divs do neither. */
  .kb-split {
    display: grid;
    grid-template-columns: var(--kb-tree-w, 280px) minmax(0, 1fr);
    height: 100%;
  }

  .kb-tree {
    height: 100%;
    padding-right: 0.75rem;
    overflow: auto;
    border-right: 1px solid var(--el-border-color-lighter, #ebeef5);
  }

  /* Keyboard handle over the splitter bar (see the template): pointer events go to the bar, the
     handle only shows while it has keyboard focus. */
  .kb-resizer {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--kb-tree-w, 280px);
    width: 3px;
    transform: translateX(-50%);
    pointer-events: none;
    opacity: 0;
    outline: none;
  }

  .kb-resizer:focus-visible {
    opacity: 1;
    background: var(--el-color-primary, #2563eb);
  }

  /* Shrinks with the tree column, and a long title ends in an ellipsis instead of being cut
     mid-glyph at the splitter. */
  .kb-node {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    cursor: default;
    font-size: 0.9rem;
    flex: 1 1 auto;
    min-width: 0;
  }

  .kb-node__label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .kb-node__icon {
    flex: none;
    font-size: 0.85rem;
  }

  /* Source group rows read as folders: bolder, amber folder icon. */
  .kb-node.is-group {
    font-weight: 600;
    color: var(--el-text-color-primary, #1f2937);
  }

  .kb-node.is-group .kb-node__icon {
    color: var(--el-color-warning, #e0a020);
  }

  .kb-node.is-doc {
    cursor: pointer;
    color: var(--el-text-color-regular, #374151);
  }

  .kb-node.is-doc .kb-node__icon {
    color: var(--el-text-color-secondary, #9ca3af);
  }

  .kb-node.is-doc:hover {
    color: var(--el-color-primary, #2563eb);
  }

  .kb-node.is-active {
    color: var(--el-color-primary, #2563eb);
    font-weight: 600;
  }

  .kb-node.is-active .kb-node__icon {
    color: var(--el-color-primary, #2563eb);
  }

  /* Make the expand/collapse caret clearly visible so groups read as foldable. */
  .kb-tree :deep(.el-tree-node__expand-icon) {
    color: var(--el-text-color-secondary, #6b7280);
    font-size: 0.8rem;
  }

  .kb-tree :deep(.el-tree-node__expand-icon.is-leaf) {
    visibility: hidden;
  }

  .kb-main {
    min-width: 0;
    height: 100%;
    padding-left: 0.75rem;
    overflow: auto;
    /* The tree's Element Plus surface is white; give the reading pane the same base. */
    background: var(--el-bg-color, #fff);
  }

  /* UiEmpty's illustration is much larger than the 0.30 icon-and-line empty state. */
  .kb-main :deep(.el-empty) {
    padding: 2rem 0;
  }

  .kb-main :deep(.el-empty__image) {
    display: none;
  }

  .kb-main :deep(.el-empty__description::before) {
    content: 'ⓘ ';
    color: var(--el-text-color-secondary, #909399);
  }

  .kb-columns {
    display: grid;
    gap: 1.5rem;
  }

  .kb-columns.is-compare {
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  }

  .kb-column__head {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin-bottom: 0.5rem;
  }

  .kb-column__head h3 {
    margin: 0;
    font-size: 1.05rem;
  }

  .kb-results__head {
    margin-bottom: 0.75rem;
    font-size: 0.9rem;
  }

  .kb-asof {
    color: var(--el-text-color-secondary, #9ca3af);
    margin-left: 0.5rem;
    font-size: 0.8rem;
  }

  .kb-results {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .kb-result {
    display: block;
    width: 100%;
    padding: 0.6rem 0.5rem;
    border: 0;
    border-bottom: 1px solid var(--el-border-color-lighter, #f5f5f5);
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .kb-result:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  .kb-result:hover {
    background: var(--el-fill-color-light, #f7f9fc);
  }

  .kb-result__title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    font-size: 0.9rem;
  }

  .kb-result__snippet {
    display: block;
    margin-top: 0.25rem;
    font-size: 0.85rem;
    color: var(--el-text-color-regular, #6b7280);
  }
</style>
