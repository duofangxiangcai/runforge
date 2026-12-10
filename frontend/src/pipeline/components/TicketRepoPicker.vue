<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { knownRepos } from '@/pipeline/ticketDesk'
  import { useTicketRepoPicker } from '@/pipeline/useTicketRepoPicker'
  import { useRelayStore } from '@/stores/relay'
  import { detach } from '@/utils/asyncGuard'

  // The repository a ticket's work lands in, picked from a list. With a GitLab configured the list is
  // a search of its projects. Without one (or while it does not answer) the list is the repositories
  // the tickets already name, and a path that is not among them is typed in and taken as it is.
  const props = withDefaults(
    defineProps<{
      modelValue: string
      label: string
      placeholder: string
      loading?: boolean
      testId?: string
    }>(),
    { loading: false, testId: 'desk-repo' },
  )

  const emit = defineEmits<{ 'update:modelValue': [repo: string] }>()

  const store = useRelayStore()
  const { t } = useI18n()
  const {
    repoOptions,
    repoSearching,
    repoSearchFailed,
    loadRepos: searchRepos,
    repoPickerUsable,
  } = useTicketRepoPicker()
  detach(searchRepos(''))

  // The held repository is an option before any search, so the select names it.
  const gitlabChoices = computed(() => {
    const held = props.modelValue
    return held && !repoOptions.value.some((o) => o.value === held)
      ? [{ label: held, value: held }, ...repoOptions.value]
      : repoOptions.value
  })

  const knownChoices = computed(() =>
    knownRepos(store.tickets, props.modelValue).map((path) => ({ label: path, value: path })),
  )

  // A cleared select holds `undefined`, which is no repository.
  const pick = (value: unknown) => emit('update:modelValue', typeof value === 'string' ? value : '')
</script>

<template>
  <div class="repo-picker">
    <el-select
      v-if="repoPickerUsable"
      :model-value="modelValue"
      filterable
      remote
      remote-show-suffix
      :remote-method="searchRepos"
      :loading="repoSearching || loading"
      :placeholder="placeholder"
      :aria-label="label"
      :data-test="testId"
      @update:model-value="pick"
    >
      <el-option
        v-for="opt in gitlabChoices"
        :key="opt.value"
        :label="opt.label"
        :value="opt.value"
      />
    </el-select>
    <el-select
      v-else
      :model-value="modelValue"
      allow-create
      :create-label="t('pipelineTickets.repoUse')"
      :loading="loading"
      :placeholder="t('pipelineTickets.repoKnownPlaceholder')"
      :aria-label="label"
      :data-test="`${testId}-known`"
      @update:model-value="pick"
    >
      <el-option
        v-for="opt in knownChoices"
        :key="opt.value"
        :label="opt.label"
        :value="opt.value"
      />
    </el-select>
    <p
      v-if="repoSearchFailed"
      class="repo-picker__note"
      :data-test="`${testId}-unreachable`"
    >
      {{ t('pipelineTickets.repoUnreachable') }}
      <el-button
        link
        type="primary"
        @click="detach(searchRepos(''))"
      >
        {{ t('common.retry') }}
      </el-button>
    </p>
  </div>
</template>

<style scoped>
  .repo-picker {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .repo-picker :deep(.el-select) {
    width: 100%;
  }

  .repo-picker__note {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs-plus);
    margin: 0;
    color: var(--el-color-warning);
    font-size: 0.75rem;
  }
</style>
