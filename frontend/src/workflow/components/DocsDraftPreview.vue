<script setup lang="ts">
  import { ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import {
    fetchHeldDraft,
    type HeldDraftPiece,
    type HeldDraftView,
  } from '@/workflow/station6Drafts'
  import LedgerTable from './LedgerTable.vue'

  // The material of a docs PendingItem: the draft pages the person confirms, redrafts or discards,
  // the review and check findings, and the ticket's Ledger `docs`. Read only; the actions are the
  // PendingItem's own.
  const props = defineProps<{ itemId: string; version: number }>()
  const { t } = useI18n()
  const view = ref<HeldDraftView | null>(null)
  const error = ref('')

  async function load() {
    error.value = ''
    try {
      view.value = await fetchHeldDraft(props.itemId, props.version)
    } catch (e) {
      view.value = null
      error.value = e instanceof Error ? e.message : String(e)
    }
  }
  watch(() => `${props.itemId}:${props.version}`, load, { immediate: true })

  const pieceTitle = (p: HeldDraftPiece) =>
    p.removedLineCount !== 0
      ? t('genericViews.docs.pieceTitleRemoved', {
          path: p.path,
          kind: p.kind,
          n: p.removedLineCount,
        })
      : t('genericViews.docs.pieceTitle', { path: p.path, kind: p.kind })
</script>

<template>
  <div
    class="draft"
    data-test="docs-draft"
  >
    <LoadErrorAlert
      v-if="error"
      :title="t('runViews.common.loadFailed')"
      :detail="error"
      @retry="load"
    />
    <template v-else-if="view">
      <el-alert
        v-if="!view.confirmable"
        type="warning"
        :closable="false"
        :title="t('genericViews.docs.notConfirmable')"
      />
      <el-alert
        v-if="view.draft.review?.kind === 'refused'"
        type="warning"
        :closable="false"
        :title="t('genericViews.docs.reviewRefused')"
      >
        <pre class="draft__pre">{{ view.draft.review.detail }}</pre>
      </el-alert>
      <ul
        v-if="view.draft.checks?.length"
        class="draft__checks"
      >
        <li
          v-for="(c, i) in view.draft.checks"
          :key="i"
        >
          <code>{{ c.check }}</code>
          {{ c.page }}: {{ c.detail }}
        </li>
      </ul>
      <el-empty
        v-if="view.draft.pieces.length === 0"
        :description="t('genericViews.docs.noPages')"
      />
      <el-collapse v-else>
        <el-collapse-item
          v-for="p in view.draft.pieces"
          :key="p.path"
          :name="p.path"
          :title="pieceTitle(p)"
        >
          <pre class="draft__pre">{{ p.content ?? '' }}</pre>
        </el-collapse-item>
      </el-collapse>
      <template v-if="view.ledger?.length">
        <h4>{{ t('genericViews.docs.ledger') }}</h4>
        <LedgerTable :entries="view.ledger" />
      </template>
    </template>
  </div>
</template>

<style scoped>
  .draft {
    display: grid;
    min-width: 0;
    gap: var(--spacing-sm);
  }

  .draft__pre {
    margin: 0;
    max-height: 24rem;
    overflow: auto;
    white-space: pre-wrap;
    font-size: var(--font-size-sm);
  }

  .draft__checks {
    margin: 0;
    padding-left: 1.25rem;
  }
</style>
