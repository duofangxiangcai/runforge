<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { RepositoryAddOutcome } from '@/stores/projects'

  // What each repository of a bulk add came to (addendum 2026-11-05, E6): a count per outcome, then
  // every repository with its outcome and, when refused, why. Shared by the namespace and the
  // dependants actions on the project page.
  const props = defineProps<{ results: RepositoryAddOutcome[] }>()
  const emit = defineEmits<{ close: [] }>()

  const { t } = useI18n()

  const counted = (outcome: RepositoryAddOutcome['outcome']): number =>
    props.results.filter((r) => r.outcome === outcome).length
  const summary = computed(() =>
    t('projects.set.bulkSummary', {
      added: counted('added'),
      changed: counted('changed'),
      skipped: counted('skipped'),
      refused: counted('refused'),
    }),
  )
  const tagType = {
    added: 'success',
    changed: 'warning',
    skipped: 'info',
    refused: 'danger',
  } as const
</script>

<template>
  <div class="bulkres">
    <p
      class="bulkres__summary"
      role="status"
      data-test="bulk-summary"
    >
      {{ summary }}
    </p>
    <ul
      class="bulkres__list"
      data-test="bulk-results"
    >
      <li
        v-for="r in results"
        :key="r.repo"
        :data-repo="r.repo"
      >
        <code>{{ r.repo }}</code>
        <el-tag
          size="small"
          :type="tagType[r.outcome]"
        >
          {{ t(`projects.set.bulkOutcome.${r.outcome}`) }}
        </el-tag>
        <span
          v-if="r.errors && r.errors.length > 0"
          class="bulkres__muted"
        >
          {{ r.errors.map((e) => e.reason).join('; ') }}
        </span>
      </li>
    </ul>
    <div class="bulkres__actions">
      <el-button
        type="primary"
        data-test="bulk-close"
        @click="emit('close')"
      >
        {{ t('projects.set.bulkClose') }}
      </el-button>
    </div>
  </div>
</template>

<style scoped>
  .bulkres {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .bulkres p {
    margin: 0;
  }

  .bulkres__summary {
    font-weight: var(--font-weight-primary);
    color: var(--el-text-color-primary);
  }

  .bulkres__list {
    margin: 0;
    padding: var(--spacing-xs) var(--spacing-md);
    list-style: none;
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--radius-md);
  }

  .bulkres__list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs) var(--spacing-sm);
    padding-block: var(--spacing-xxs);
  }

  .bulkres__list code {
    font-family: var(--wb-font-mono);
    color: var(--el-text-color-primary);
    overflow-wrap: anywhere;
  }

  .bulkres__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--spacing-sm);
  }

  .bulkres__muted {
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }
</style>
