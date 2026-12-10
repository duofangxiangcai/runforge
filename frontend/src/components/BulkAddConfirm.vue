<script setup lang="ts">
  import { useI18n } from '@/i18n/composable'
  import type { ProjectRepoRole } from '@/stores/projects'

  // The confirm step of a bulk add on the project page (addendum 2026-11-05, E6): what will be
  // added and with which role (for read, what that means: design record §6.4), every repository
  // listed (the `detail` slot says why one is there), the limit of one bulk add, a failed add, and
  // Cancel / Confirm. Shared by the namespace and the dependants actions; the dialog owns the
  // request (`useBulkAdd`).
  defineProps<{
    repos: string[]
    role: ProjectRepoRole
    text: string
    tooManyText: string
    tooMany: boolean
    adding: boolean
    addError: string
  }>()
  const emit = defineEmits<{ confirm: []; cancel: [] }>()
  defineSlots<{ detail?: (props: { repo: string }) => unknown }>()

  const { t } = useI18n()
</script>

<template>
  <div class="bulkconf">
    <p data-test="bulk-confirm-text">{{ text }}</p>
    <p
      v-if="role === 'read'"
      class="bulkconf__muted"
      data-test="bulk-read-hint"
    >
      {{ t('projects.set.readHint') }}
    </p>
    <ul
      class="bulkconf__list"
      data-test="bulk-candidates"
    >
      <li
        v-for="repo in repos"
        :key="repo"
        :data-repo="repo"
      >
        <code>{{ repo }}</code>
        <slot
          name="detail"
          :repo="repo"
        />
      </li>
    </ul>
    <el-alert
      v-if="tooMany"
      type="warning"
      show-icon
      :closable="false"
      :title="tooManyText"
      data-test="bulk-too-many"
    />
    <p
      v-if="addError"
      class="bulkconf__warn"
      role="alert"
      data-test="bulk-add-error"
    >
      {{ t('projects.set.bulkFailed') }}: {{ addError }}
    </p>
    <div class="bulkconf__actions">
      <el-button
        data-test="bulk-cancel"
        @click="emit('cancel')"
      >
        {{ t('projects.set.bulkCancel') }}
      </el-button>
      <el-button
        type="primary"
        :loading="adding"
        :disabled="tooMany"
        data-test="bulk-confirm"
        @click="emit('confirm')"
      >
        <el-icon><Plus /></el-icon>
        {{ t('projects.set.bulkConfirm', { count: repos.length }) }}
      </el-button>
    </div>
  </div>
</template>

<style scoped>
  .bulkconf {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .bulkconf p {
    margin: 0;
  }

  .bulkconf__list {
    margin: 0;
    padding: var(--spacing-xs) var(--spacing-md);
    list-style: none;
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--radius-md);
  }

  .bulkconf__list li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--spacing-xxs) var(--spacing-sm);
    padding-block: var(--spacing-xxs);
  }

  .bulkconf__list code {
    font-family: var(--wb-font-mono);
    color: var(--el-text-color-primary);
    overflow-wrap: anywhere;
  }

  .bulkconf__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--spacing-sm);
  }

  .bulkconf__muted {
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .bulkconf__warn {
    font-size: var(--font-size-micro);
    color: var(--el-color-warning);
  }
</style>
