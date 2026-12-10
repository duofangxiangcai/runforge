<script setup lang="ts">
  import { computed, reactive, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useProjectsStore, type Project } from '@/stores/projects'
  import { createRequestSequence } from '@/utils/asyncGuard'

  // Copy a project (addendum 2026-11-05, E7): asks for the new key and name and copies the
  // source's repository set under them. The key starts empty, since it is fixed once created and
  // names the project in tickets; the name starts from the source's. A refusal (a taken key, a
  // source archived meanwhile) is shown inside the dialog, which stays open. The page opens it
  // through `open(source)` and opens the copy on `copied`.
  const emit = defineEmits<{ copied: [copy: Project] }>()

  const { t } = useI18n()
  const store = useProjectsStore()

  const visible = ref(false)
  const source = ref<Project | null>(null)
  const form = reactive({ key: '', name: '' })
  const refusal = ref('')
  // A copy answering after the dialog was opened again (for another source) is not this dialog's
  // any more: the list reloads with it, and the dialog on screen stays as it is.
  const copies = createRequestSequence()

  const title = computed(() => t('projects.copy.title', { name: source.value?.name ?? '' }))

  function open(from: Project): void {
    copies.cancel()
    source.value = from
    Object.assign(form, { key: '', name: t('projects.copy.defaultName', { name: from.name }) })
    refusal.value = ''
    visible.value = true
  }
  defineExpose({ open })

  // Return false to keep the dialog open (Ui contract).
  async function submit(values: Record<string, unknown>): Promise<boolean | undefined> {
    const from = source.value
    if (!from) return false
    const input = {
      key: String(values.key ?? '').trim(),
      name: String(values.name ?? '').trim(),
    }
    refusal.value = ''
    if (!input.key || !input.name) {
      refusal.value = t('projects.copy.required')
      return false
    }
    const token = copies.begin()
    try {
      const copy = await store.copy(from.id, input)
      if (!copies.isCurrent(token)) return false
      emit('copied', copy)
    } catch (e) {
      if (copies.isCurrent(token)) {
        refusal.value = `${t('projects.copy.failed')}: ${e instanceof Error ? e.message : String(e)}`
      }
      return false
    }
  }
</script>

<template>
  <el-dialog
    v-model="visible"
    v-model:form-value="form"
    :title="title"
    :on-submit="submit"
    data-test="copy-dialog"
  >
    <p
      class="pj-copy__lead"
      data-test="copy-lead"
    >
      {{ t('projects.copy.lead') }}
    </p>
    <el-form-item
      prop="key"
      :label="t('projects.key')"
      required
    >
      <el-input
        v-model="form.key"
        :placeholder="t('projects.keyPlaceholder')"
        data-test="copy-key"
      />
      <p class="wb-field-hint">{{ t('projects.keyHint') }}</p>
    </el-form-item>
    <el-form-item
      prop="name"
      :label="t('projects.name')"
      required
    >
      <el-input
        v-model="form.name"
        :placeholder="t('projects.namePlaceholder')"
        data-test="copy-name"
      />
    </el-form-item>
    <p
      v-if="refusal"
      class="pj-copy__refusal"
      role="alert"
      data-test="copy-refusal"
    >
      {{ refusal }}
    </p>
  </el-dialog>
</template>

<style scoped>
  .pj-copy__lead {
    margin: 0 0 var(--spacing-md);
    font-size: var(--font-size-mini);
    line-height: var(--line-height-base);
    color: var(--el-text-color-regular);
  }

  .pj-copy__refusal {
    margin: 0;
    font-size: var(--font-size-micro);
    color: var(--el-color-danger);
  }
</style>
