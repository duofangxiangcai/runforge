<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useBulkAdd, useBulkListing } from '@/composables/useBulkAdd'
  import { MAX_BULK_REPOSITORIES, useProjectsStore, type ProjectRepoRole } from '@/stores/projects'
  import BulkAddConfirm from './BulkAddConfirm.vue'
  import BulkAddResults from './BulkAddResults.vue'

  // Every repository of one GitLab namespace at once (addendum 2026-11-05, E6), on the project
  // page. The namespace comes from a group header or is typed; the server lists its projects
  // (direct ones, its subgroups' only when asked), the dialog confirms with the ones not in the set
  // yet, adds them with the role the entry row holds, and then shows what each one came to. The
  // page opens it through `open(namespace)`.
  const props = defineProps<{ projectId: number; role: ProjectRepoRole }>()

  const { t } = useI18n()
  const store = useProjectsStore()

  const visible = ref(false)
  const namespace = ref('')
  const subgroups = ref(false)
  const {
    data: listing,
    busy: listingBusy,
    error: listError,
    list: readListing,
    cancel: cancelListing,
  } = useBulkListing(() =>
    store.listNamespaceProjects(props.projectId, namespace.value.trim(), subgroups.value),
  )

  const toAdd = computed(() =>
    listing.value?.listing === 'ok'
      ? listing.value.projects.filter((p) => p.member === null).map((p) => p.path)
      : [],
  )
  const inSet = computed(() => listing.value?.projects.filter((p) => p.member !== null).length ?? 0)
  const { adding, addError, results, tooMany, roleLabel, confirm, reset } = useBulkAdd(
    () => props.projectId,
    () => props.role,
    () => toAdd.value,
  )

  function list(): void {
    if (!namespace.value.trim()) return
    reset()
    void readListing()
  }

  // The question is fixed while it is asked and once it has been answered by an add, so the
  // listing on screen always is the one for the namespace and switch shown. Editing the namespace
  // drops a listing made for the one before; turning the switch lists again, as Enter does.
  const asking = computed(() => listingBusy.value || adding.value || results.value !== null)

  function setNamespace(value: unknown): void {
    namespace.value = typeof value === 'string' ? value : ''
    cancelListing()
    reset()
  }

  function setSubgroups(on: unknown): void {
    subgroups.value = on === true
    list()
  }

  // A namespace from a group header is listed at once; an empty one waits for the admin to type.
  function open(ns: string): void {
    cancelListing()
    reset()
    namespace.value = ns
    subgroups.value = false
    visible.value = true
    if (ns) list()
  }
  defineExpose({ open })

  const listingProblem = computed(() => {
    const l = listing.value
    if (!l || l.listing === 'ok') return ''
    return l.listing === 'not-configured'
      ? t('projects.set.bulkNotConfigured')
      : t('projects.set.bulkListingFailed', { namespace: l.namespace, reason: l.listing })
  })
</script>

<template>
  <el-dialog
    v-model="visible"
    width="min(640px, 96vw)"
    :show-footer="false"
    data-test="bulk-dialog"
  >
    <template #header>
      <span>{{ t('projects.set.bulkTitle') }}</span>
    </template>

    <div class="nsbulk">
      <p class="nsbulk__muted">{{ t('projects.set.bulkLead') }}</p>

      <div class="nsbulk__ask">
        <el-input
          :model-value="namespace"
          class="nsbulk__namespace"
          :disabled="asking"
          :placeholder="t('projects.set.bulkNamespacePlaceholder')"
          :aria-label="t('projects.set.bulkNamespace')"
          data-test="bulk-namespace"
          @update:model-value="setNamespace"
          @keydown.enter="list"
        />
        <el-checkbox
          :model-value="subgroups"
          :label="t('projects.set.bulkSubgroups')"
          :disabled="asking"
          data-test="bulk-subgroups"
          @update:model-value="setSubgroups"
        />
        <el-button
          type="default"
          :loading="listingBusy"
          :disabled="!namespace.trim() || adding || results !== null"
          data-test="bulk-list"
          @click="list"
        >
          <AppIcon name="list" />
          {{ t('projects.set.bulkList') }}
        </el-button>
      </div>

      <p
        v-if="listError"
        class="nsbulk__warn"
        role="alert"
        data-test="bulk-list-error"
      >
        {{ t('projects.set.bulkListFailed') }}: {{ listError }}
      </p>

      <template v-if="listing && !results">
        <el-alert
          v-if="listingProblem"
          type="warning"
          show-icon
          :closable="false"
          :title="listingProblem"
          data-test="bulk-listing-failed"
        />
        <template v-else>
          <el-alert
            v-if="listing.truncated"
            type="warning"
            show-icon
            :closable="false"
            :title="t('projects.set.bulkTruncated')"
            data-test="bulk-truncated"
          />
          <p
            v-if="inSet > 0"
            class="nsbulk__muted"
            data-test="bulk-members"
          >
            {{ t('projects.set.bulkMembers', { count: inSet }) }}
          </p>
          <p
            v-if="toAdd.length === 0"
            data-test="bulk-nothing"
          >
            {{ t('projects.set.bulkNothing', { namespace: listing.namespace }) }}
          </p>
          <BulkAddConfirm
            v-else
            :role="role"
            :repos="toAdd"
            :text="
              t('projects.set.bulkConfirmText', {
                count: toAdd.length,
                namespace: listing.namespace,
                role: roleLabel,
              })
            "
            :too-many-text="
              t('projects.set.bulkTooMany', { max: MAX_BULK_REPOSITORIES, count: toAdd.length })
            "
            :too-many="tooMany"
            :adding="adding"
            :add-error="addError"
            @confirm="confirm"
            @cancel="visible = false"
          />
        </template>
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
  .nsbulk {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    font-size: var(--font-size-mini);
    line-height: var(--line-height-base);
    color: var(--el-text-color-regular);
  }

  .nsbulk p {
    margin: 0;
  }

  .nsbulk__ask {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .nsbulk__namespace {
    flex: 1 1 16rem;
    min-width: 0;
  }

  .nsbulk__muted {
    font-size: var(--font-size-micro);
    color: var(--el-text-color-secondary);
  }

  .nsbulk__warn {
    font-size: var(--font-size-micro);
    color: var(--el-color-warning);
  }
</style>
