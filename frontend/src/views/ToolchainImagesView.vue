<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { RouterLink, useRoute } from 'vue-router'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import TicketRepoPicker from '@/pipeline/components/TicketRepoPicker.vue'
  import { stationLabel } from '@/workflow/stationDisplay'
  import { createRequestSequence, detach, settleLatest } from '@/utils/asyncGuard'
  import {
    fetchToolchainRun,
    startToolchainRun,
    type ToolchainBinding,
    type ToolchainRequest,
    type ToolchainRunLink,
  } from '@/workflow/toolchainApi'

  // Request the toolchain image of a repository and follow its run. The repository is picked, never
  // typed as an id; `?repo=` pre-fills it (the run page's "Request toolchain image" button). The
  // backend keeps one toolchain run per repository, so the page shows that run: the one just
  // requested, or the one that already existed.
  const route = useRoute()
  const { t } = useI18n()

  const repo = ref(typeof route.query.repo === 'string' ? route.query.repo : '')
  const ref_ = ref('main')
  const stack = ref('')
  const baseImage = ref('')
  const packages = ref('')
  const note = ref('')
  const busy = ref(false)
  const error = ref('')
  const created = ref<boolean | null>(null)
  const linked = ref<ToolchainRunLink | null>(null)
  const binding = ref<ToolchainBinding>(null)

  // One request is current: a lookup or start answered for a repository the form no longer shows
  // is dropped (picking another repository starts a new lookup).
  const requests = createRequestSequence()

  const canSubmit = computed(() => repo.value.trim() !== '' && ref_.value.trim() !== '')

  async function lookup(): Promise<void> {
    error.value = ''
    linked.value = null
    binding.value = null
    created.value = null
    if (repo.value === '') {
      requests.cancel()
      return
    }
    const asked = repo.value
    const done = await settleLatest(
      requests,
      () => fetchToolchainRun(asked),
      t('toolchain.lookupFailed'),
    )
    if (done.status === 'superseded') return
    if (done.status === 'ok') {
      linked.value = done.value.run
      binding.value = done.value.binding
    } else error.value = done.message
  }

  function requestOf(): ToolchainRequest | undefined {
    const request: ToolchainRequest = {}
    if (stack.value.trim()) request.stack = stack.value.trim()
    if (baseImage.value.trim()) request.baseImage = baseImage.value.trim()
    const names = packages.value
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p !== '')
    if (names.length > 0) request.packages = names
    if (note.value.trim()) request.note = note.value.trim()
    return Object.keys(request).length > 0 ? request : undefined
  }

  async function submit(): Promise<void> {
    if (!canSubmit.value || busy.value) return
    busy.value = true
    error.value = ''
    const request = requestOf()
    const done = await settleLatest(
      requests,
      () =>
        startToolchainRun({
          subjectRepo: repo.value.trim(),
          ref: ref_.value.trim(),
          ...(request ? { request } : {}),
        }),
      t('toolchain.startFailed'),
    )
    busy.value = false
    if (done.status === 'superseded') return
    if (done.status === 'failed') {
      error.value = done.message
      return
    }
    created.value = done.value.created
    ElMessage.success(t(done.value.created ? 'toolchain.created' : 'toolchain.existing'))
    const link = await settleLatest(
      requests,
      () => fetchToolchainRun(repo.value.trim()),
      t('toolchain.lookupFailed'),
    )
    if (link.status === 'superseded') return
    const fallback = { runId: done.value.runId, station: '', state: '', ended: false }
    linked.value = link.status === 'ok' && link.value.run ? link.value.run : fallback
    if (link.status === 'ok') binding.value = link.value.binding
  }

  watch(repo, () => detach(lookup()))
  onMounted(() => detach(lookup()))
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('toolchain.title')"
        :subtitle="t('toolchain.description')"
      />
    </template>

    <el-card>
      <el-alert
        v-if="error"
        type="error"
        show-icon
        :closable="false"
        :title="error"
        data-test="toolchain-error"
      />
      <el-form-item :label="t('toolchain.repo')">
        <TicketRepoPicker
          v-model="repo"
          :label="t('toolchain.repo')"
          :placeholder="t('toolchain.repoPlaceholder')"
          test-id="toolchain-repo"
        />
      </el-form-item>
      <el-form-item :label="t('toolchain.ref')">
        <el-input
          v-model="ref_"
          data-test="toolchain-ref"
        />
      </el-form-item>
      <el-form-item :label="t('toolchain.stack')">
        <el-input
          v-model="stack"
          :placeholder="t('toolchain.stackPlaceholder')"
          data-test="toolchain-stack"
        />
      </el-form-item>
      <el-form-item :label="t('toolchain.baseImage')">
        <el-input
          v-model="baseImage"
          data-test="toolchain-base-image"
        />
      </el-form-item>
      <el-form-item :label="t('toolchain.packages')">
        <el-input
          v-model="packages"
          :placeholder="t('toolchain.packagesPlaceholder')"
          data-test="toolchain-packages"
        />
      </el-form-item>
      <el-form-item :label="t('toolchain.note')">
        <el-input
          v-model="note"
          type="textarea"
          :rows="3"
          data-test="toolchain-note"
        />
      </el-form-item>
      <el-button
        type="primary"
        :loading="busy"
        :disabled="!canSubmit"
        data-test="toolchain-submit"
        @click="detach(submit())"
      >
        {{ t('toolchain.submit') }}
      </el-button>
    </el-card>

    <el-card
      v-if="linked"
      data-test="toolchain-linked"
    >
      <p>
        {{
          created === null
            ? t('toolchain.linkedRun')
            : t(created ? 'toolchain.created' : 'toolchain.existing')
        }}
      </p>
      <p v-if="linked.station">
        {{
          t('toolchain.state', {
            station: stationLabel(linked.station, t),
            ended: t(linked.ended ? 'toolchain.ended' : 'toolchain.running'),
          })
        }}
      </p>
      <RouterLink
        :to="{ name: 'pipeline-run', params: { id: linked.runId } }"
        data-test="toolchain-run-link"
      >
        {{ t('toolchain.openRun', { id: linked.runId.slice(0, 8) }) }}
      </RouterLink>
    </el-card>
    <el-empty
      v-else-if="repo"
      :description="t('toolchain.noRun')"
      data-test="toolchain-none"
    />
    <el-card
      v-if="repo && !error"
      :header="t('toolchain.binding')"
      data-test="toolchain-binding"
    >
      <p v-if="binding === null">{{ t('toolchain.noBinding') }}</p>
      <p v-else-if="'unreadable' in binding">
        {{ t('toolchain.bindingUnreadable', { why: String(binding.unreadable) }) }}
      </p>
      <pre
        v-else
        class="toolchain-binding"
        >{{ JSON.stringify(binding, null, 2) }}</pre>
    </el-card>
  </AppPage>
</template>

<style scoped>
  .toolchain-binding {
    margin: 0;
    white-space: pre-wrap;
    font-size: var(--font-size-sm);
  }
</style>
