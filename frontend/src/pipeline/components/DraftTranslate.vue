<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { WRITE_LANGS, type WriteLang } from '@/relay/contract'
  import { useRelayStore } from '@/stores/relay'

  // The way in for an author who thinks in Chinese. A ticket is stored in English or German and never
  // in Chinese (see `writeLanguage.ts`), so the sequence is: type freely, press a language, read what
  // came back, fix it, submit.
  //
  // The translation lands **in the boxes**, not beside them. That is the whole point of the control:
  // what gets stored is the text the author looked at, not something a save did to it on the way past.
  // Translating silently during submit would put sentences into ERPNext that nobody has ever read, and
  // the author would find out when a colleague quotes something they did not write.
  //
  // Every field goes in one call. The create dialog holds a title and an explanation about the same
  // thing, and rendering them separately lets the same term come back two ways: a ticket whose
  // heading and body disagree reads as two different asks.
  const props = withDefaults(
    defineProps<{
      // Field name -> what the author has typed. Field names are the caller's to choose; they come
      // back on the same keys.
      texts: Record<string, string>
      disabled?: boolean
    }>(),
    { disabled: false },
  )
  const emit = defineEmits<{ (e: 'update:texts', texts: Record<string, string>): void }>()

  const { t: tr } = useI18n()
  const store = useRelayStore()

  // What the boxes held before the last translation, kept so a rendering the author dislikes is one
  // press from being undone; otherwise the only way back to their own sentence is to retype it, and
  // they have just watched it be replaced. Held only while it still describes the boxes: once they
  // type over the result, "the original" is no longer what undo would restore, so the offer goes away.
  const original = ref<Record<string, string> | null>(null)
  const applied = ref<Record<string, string> | null>(null)

  const same = (a: Record<string, string>, b: Record<string, string>) =>
    Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k])

  watch(
    () => props.texts,
    (next) => {
      if (applied.value && !same(applied.value, next)) {
        original.value = null
        applied.value = null
      }
    },
    { deep: true },
  )

  const empty = computed(() => !Object.values(props.texts).some((t) => t.trim()))
  // Nothing here reads the draft's language. This control used to tint itself and change its tooltip
  // while the boxes held Chinese; the refusal it was anticipating still happens where it is enforced,
  // on the server, which refuses Chinese prose and says so, so the anticipation was one more thing
  // changing under the author mid-sentence. It is a button you press when you want it.
  const canUndo = computed(() => original.value !== null)

  async function translate(lang: WriteLang) {
    if (empty.value || props.disabled || store.translatingDraft) return
    const before = { ...props.texts }
    try {
      const rendered = await store.translateDraft(before, lang)
      // Merged over what was there, not substituted for it: a field that was blank going in gets no
      // answer back, and replacing the whole set would silently drop it.
      const next = { ...before, ...rendered }
      original.value = before
      applied.value = next
      emit('update:texts', next)
    } catch (e) {
      // Nothing goes in the boxes. A half-applied translation is worse than none: the author would be
      // looking at a mixture with no way to tell which half is theirs.
      ElMessage.error(e instanceof Error ? e.message : tr('tickets.draftTranslateFailed'))
    }
  }

  function undo() {
    if (!original.value) return
    emit('update:texts', { ...original.value })
    original.value = null
    applied.value = null
  }

  // The dropdown's command is typed loosely by the library; ours are always the two language codes or
  // the undo marker, so it is narrowed here rather than at every item.
  function onCommand(command: string | number | object) {
    if (command === 'undo') undo()
    else void translate(command as WriteLang)
  }
</script>

<template>
  <!-- One trigger, languages behind it, sitting under or beside the box it acts on: the control is
       needed by a minority of drafts, and a row of its own would spend the most legible space on the
       panel on something most authors never press. -->
  <div class="draft-translate draft-translate--menu">
    <el-dropdown
      :disabled="disabled || empty || store.translatingDraft"
      @command="onCommand"
    >
      <!-- Icon-only, the same weight as the paperclip beside it. A labelled button here would read as a
         rival to Send, and this is not an action most comments need. -->
      <el-button
        size="small"
        icon="language"
        class="draft-translate__trigger"
        :loading="store.translatingDraft"
        :disabled="disabled || empty || store.translatingDraft"
        :title="$t('tickets.draftTranslate')"
        :aria-label="$t('tickets.draftTranslate')"
      />
      <template #dropdown>
        <el-dropdown-item
          v-for="lang in WRITE_LANGS"
          :key="lang"
          :command="lang"
          :class="`draft-translate__to draft-translate__to--${lang}`"
        >
          {{ $t('tickets.draftTranslateTo', { lang: lang.toUpperCase() }) }}
        </el-dropdown-item>
        <el-dropdown-item
          v-if="canUndo"
          command="undo"
          divided
          class="draft-translate__undo"
        >
          {{ $t('tickets.draftUndoTranslate') }}
        </el-dropdown-item>
      </template>
    </el-dropdown>
    <!-- No caption beside the button. It used to write one line whenever the draft could not be sent
         as it stands; the same sentence is what submit answers with (the server refuses Chinese
         prose and says so), so stating it while somebody is still typing only
         put standing text next to a control they are about to press anyway. The button keeps the
         warning tint and says the same thing on hover. -->
  </div>
</template>

<style scoped>
  .draft-translate--menu {
    display: flex;
    align-items: center;
    gap: var(--spacing-xs, 8px);
    min-width: 0;
  }
</style>
