<script setup lang="ts">
  import { nextTick, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'

  // A piece of ticket text that reads as text and turns into a box on "Edit". The box starts from the
  // stored value; Save hands the trimmed text up and the box stays open until the parent's save is
  // over (`saving` back to false). It closes when the value then holds the saved text, and stays
  // open with the draft in it when the save failed. Escape or Cancel drops the draft; Ctrl+Enter (or
  // Enter in a one-line box) saves. Focus goes back to "Edit" when the box closes.
  const props = withDefaults(
    defineProps<{
      value: string
      label: string
      multiline?: boolean
      placeholder?: string
      saving?: boolean
      // Whether an empty text may be saved: a description may be emptied, a title may not.
      allowEmpty?: boolean
      // What is read when it is not the stored text (a translation); the box still edits `value`.
      shown?: string
      // No edit at all, while what is read cannot be written back (a Chinese reading).
      readonly?: boolean
    }>(),
    {
      multiline: false,
      placeholder: '',
      saving: false,
      allowEmpty: false,
      shown: undefined,
      readonly: false,
    },
  )

  const emit = defineEmits<{ save: [text: string] }>()

  const { t } = useI18n()

  const editing = ref(false)
  const draft = ref('')
  // The text handed up by the last Save, until its outcome is known.
  const pending = ref<string | null>(null)
  const box = ref<HTMLElement | null>(null)
  const root = ref<HTMLElement | null>(null)

  async function begin() {
    draft.value = props.value
    editing.value = true
    await nextTick()
    box.value?.querySelector<HTMLElement>('input, textarea')?.focus()
  }

  async function close() {
    editing.value = false
    pending.value = null
    await nextTick()
    root.value?.querySelector<HTMLElement>('.inline-text__edit')?.focus()
  }

  function cancel() {
    void close()
  }

  function save() {
    const text = draft.value.trim()
    if (!text && !props.allowEmpty) return
    if (text === props.value.trim()) {
      void close()
      return
    }
    pending.value = text
    emit('save', text)
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') cancel()
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || !props.multiline)) {
      e.preventDefault()
      save()
    }
  }

  // The parent keys this component by ticket, so a draft never survives into another ticket. A value
  // that changes underneath an open box (somebody else's edit) leaves the draft alone.
  watch(
    () => props.saving,
    (now, before) => {
      if (before && !now && pending.value !== null) {
        if (props.value.trim() === pending.value) void close()
        else pending.value = null
      }
    },
  )
</script>

<template>
  <div
    ref="root"
    class="inline-text"
    :class="{ 'is-editing': editing }"
  >
    <template v-if="!editing">
      <div class="inline-text__view">
        <slot>
          <span
            v-if="shown ?? value"
            class="inline-text__value"
          >
            {{ shown ?? value }}
          </span>
          <span
            v-else
            class="inline-text__empty"
          >
            {{ placeholder }}
          </span>
        </slot>
      </div>
      <el-button
        v-if="!readonly"
        class="inline-text__edit"
        icon="pen"
        color="text"
        size="small"
        :aria-label="t('pipelineTickets.editField', { field: label })"
        :title="t('pipelineTickets.editField', { field: label })"
        @click="begin"
      />
    </template>
    <div
      v-else
      ref="box"
      class="inline-text__box"
      @keydown="onKeydown"
    >
      <el-input
        v-model="draft"
        :type="multiline ? 'textarea' : 'text'"
        :autosize="multiline ? { minRows: 4, maxRows: 16 } : undefined"
        :placeholder="placeholder"
        :aria-label="label"
      />
      <div class="inline-text__actions">
        <el-button
          color="dark"
          @click="cancel"
        >
          {{ t('pipelineTickets.cancel') }}
        </el-button>
        <el-button
          type="primary"
          :loading="saving"
          :disabled="!draft.trim() && !allowEmpty"
          @click="save"
        >
          {{ t('pipelineTickets.save') }}
        </el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
  .inline-text {
    display: flex;
    align-items: flex-start;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .inline-text__view {
    flex: 1 1 auto;
    min-width: 0;
  }

  .inline-text__value {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .inline-text__empty {
    color: var(--el-text-color-placeholder);
    font-style: italic;
  }

  /* Quiet until the text is pointed at or the button itself has focus. */
  .inline-text__edit {
    flex: none;
    opacity: 0.45;
    transition: opacity 0.15s;
  }

  .inline-text:hover .inline-text__edit,
  .inline-text__edit:focus-visible {
    opacity: 1;
  }

  .inline-text__box {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--spacing-sm);
    min-width: 0;
  }

  .inline-text__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--spacing-sm);
  }

  @media (prefers-reduced-motion: reduce) {
    .inline-text__edit {
      transition: none;
    }
  }
</style>
