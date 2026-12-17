<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { MAX_FILES, MAX_FILE_BYTES, formatFileSize } from '@/relay/attachments'
  import { runClarifyLoop } from '@/relay/clarifyFlow'
  import DraftTranslate from '@/pipeline/components/DraftTranslate.vue'
  import {
    maxFileMb,
    useTicketLabels,
    useValidatePick,
    type PickedEntry,
  } from '@/relay/components/ticketShared'
  import { suggestFields } from '@/relay/formFill'
  import TicketTargetPicker from '@/pipeline/components/TicketTargetPicker.vue'
  import { isCompleteTarget, type TicketTarget } from '@/pipeline/ticketTarget'
  import TicketTypeMenu from '@/pipeline/components/TicketTypeMenu.vue'
  import { REQUIREMENT_REF_MAX } from '@/pipeline/ticketDesk'
  import { RELAY_TYPES } from '@/relay/contract'
  import type { CreateTicketInput, Suggestion, TicketSource } from '@/relay/contract'
  import { useRelayStore } from '@/stores/relay'
  import { createRequestSequence, detach } from '@/utils/asyncGuard'

  // A new ticket, written where the details of one would otherwise be. Only what the pipeline needs
  // to pick a ticket up: where it lives, what it is, which way it goes, the repository its work lands
  // in and what it asks for. The tracker numbers it; the page then opens it.
  const emit = defineEmits<{ created: [id: string]; cancel: [] }>()

  const store = useRelayStore()
  const { t } = useI18n()
  const { sourceLabel } = useTicketLabels()
  const validatePick = useValidatePick()

  const sources = computed(() => store.availableSources)
  const form = reactive({
    source: (sources.value[0] ?? 'erpnext') as TicketSource,
    title: '',
    ticketType: '',
    repo: '',
    // A workbench project and its line instead of a repository (design record 2026-11-04, §5.1).
    project: '',
    line: '',
    requirementRef: '',
    description: '',
  })
  const submitting = ref(false)
  const tried = ref(false)

  // The sources load after the page: take the first one once they are there.
  watch(sources, (list) => {
    if (!list.includes(form.source) && list[0]) form.source = list[0]
  })

  const sourceOptions = computed(() =>
    sources.value.map((s) => ({ label: sourceLabel(s), value: s })),
  )

  // The source's own types; this build's four when the vocabulary could not be read.
  const typeNames = computed(() => {
    const names = (store.ticketTypesBySource[form.source] ?? store.ticketTypes).map((o) => o.name)
    return names.length ? names : RELAY_TYPES
  })
  watch(typeNames, (names) => {
    if (!names.includes(form.ticketType)) form.ticketType = ''
  })

  // ---- Filled in by the AI ----------------------------------------------------------------------
  // A sentence or two in the author's own words; the model asks back while it is unsure (one question
  // at a time, in a prompt), then fills the fields once from the clarified text. It only proposes:
  // the author reads the fields and creates the ticket. Without a model, a simple rule fills what it
  // can and says so.
  const brief = ref('')
  const filling = ref(false)
  const differences = ref<string[] | null>(null)
  const fillSeq = createRequestSequence()

  function applySuggestion(s: Suggestion) {
    const title = s.title?.en || s.title?.de
    if (title) form.title = title
    if (s.ticketType && typeNames.value.includes(s.ticketType)) form.ticketType = s.ticketType
    if (s.description) form.description = s.description
  }

  async function ask(question: string, token: number): Promise<string | null> {
    if (!fillSeq.isCurrent(token)) return null
    try {
      const answer = await ElMessageBox.prompt(question, t('pipelineTickets.create.ai.question'), {
        inputType: 'text',
        inputPlaceholder: t('pipelineTickets.create.ai.answerPlaceholder'),
        confirmButtonText: t('pipelineTickets.create.ai.answer'),
        cancelButtonText: t('pipelineTickets.cancel'),
      })
      return (answer.value ?? '').trim() || null
    } catch {
      return null
    }
  }

  async function fill() {
    if (filling.value) return
    const text = brief.value.trim()
    if (!text) {
      ElMessage.info(t('pipelineTickets.create.ai.needBrief'))
      return
    }
    filling.value = true
    differences.value = null
    const token = fillSeq.begin()
    try {
      const result = await runClarifyLoop([{ role: 'draft', text }], {
        clarifyRound: (turns) => store.clarifyRound(turns),
        suggest: (clarified) => store.suggest(clarified),
        ask: (question) => ask(question, token),
        // Only while the form that asked is still on screen.
        apply: (s) => fillSeq.isCurrent(token) && applySuggestion(s),
        offline: () => suggestFields(text),
      })
      if (!fillSeq.isCurrent(token)) return
      differences.value = result.warning
      if (result.outcome === 'done') ElMessage.success(t('pipelineTickets.create.ai.filled'))
      else if (result.outcome === 'fallback') {
        ElMessage.warning(t('pipelineTickets.create.ai.fallback'))
      }
    } finally {
      filling.value = false
    }
  }

  // ---- Files ------------------------------------------------------------------------------------
  // Picked here, sent once the ticket exists (a file attaches to a ticket, so there is nothing to
  // attach it to before). The picker reports each file as it is added; a file is taken back off by its
  // own row, which tells the picker too.
  const files = ref<File[]>([])

  function onPick(file: PickedEntry) {
    if (file.raw && !files.value.includes(file.raw)) files.value = [...files.value, file.raw]
  }
  const validate = (file: File) => validatePick(file, files.value)

  function unpick(entry: PickedEntry, remove: (uid?: number) => void) {
    remove(entry.uid)
    files.value = files.value.filter((f) => f !== entry.raw)
  }

  // The title and the description go to the translate button together, so both come back worded
  // alike.
  const prose = computed(() => ({ title: form.title, description: form.description }))
  function applyProse(next: Record<string, string>) {
    form.title = next.title ?? form.title
    form.description = next.description ?? form.description
  }

  // ---- Submit -----------------------------------------------------------------------------------
  const missingTitle = computed(() => form.title.trim() === '')
  const missingType = computed(() => form.ticketType === '')

  // Where the work lands: the repository picker alone until a workbench project takes tickets here.
  const target = computed<TicketTarget>(() => ({
    repo: form.repo ?? '',
    project: form.project,
    line: form.line,
  }))
  // Only the projects the chosen source can carry (none for Jira without JIRA_FIELD_PROJECT).
  const projects = computed(() => store.projectsFor(form.source))
  const offersProjects = computed(() => projects.value.length > 0 || form.project !== '')
  const missingLine = computed(() => !isCompleteTarget(target.value, projects.value))
  function setTarget(next: TicketTarget) {
    form.repo = next.repo
    form.project = next.project
    form.line = next.line
  }

  // The ticket is real once the tracker answers, whatever happens to the form meanwhile; opening it
  // is only right while the form that asked is still on screen.
  const submitSeq = createRequestSequence()
  onBeforeUnmount(() => {
    submitSeq.cancel()
    fillSeq.cancel()
  })

  async function submit() {
    tried.value = true
    if (missingTitle.value || missingType.value || missingLine.value || submitting.value) return
    submitting.value = true
    const token = submitSeq.begin()
    const input: CreateTicketInput = {
      source: form.source,
      // ERPNext holds one title; the other two languages are read-time translations of it.
      title: { en: form.title.trim(), de: '', zh: '' },
      description: form.description.trim(),
      ticketType: form.ticketType,
      requirementRef: form.requirementRef.trim(),
      // A cleared select holds `undefined`, which is no repository.
      repo: form.repo ?? '',
      // Sent only for a project ticket, so a repo-named ticket is created exactly as before.
      ...(form.project ? { project: form.project, line: form.line } : {}),
    }
    try {
      let created: { id: string }
      if (files.value.length) {
        // The ticket is real before a file can fail, so a failed file is named, not thrown.
        const result = await store.createWithAttachments(input, files.value, [])
        created = result.ticket
        if (result.failedAttachments.length) {
          ElMessage.warning(
            t('pipelineTickets.create.filesFailed', {
              id: created.id,
              files: result.failedAttachments.map((f) => f.fileName).join(', '),
            }),
          )
        } else ElMessage.success(t('pipelineTickets.create.created', { id: created.id }))
      } else {
        created = await store.create(input)
        ElMessage.success(t('pipelineTickets.create.created', { id: created.id }))
      }
      if (submitSeq.isCurrent(token)) emit('created', created.id)
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('pipelineTickets.saveFailed'))
    } finally {
      submitting.value = false
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      detach(submit())
    } else if (e.key === 'Escape') emit('cancel')
  }
</script>

<template>
  <form
    class="desk-create"
    data-test="desk-create"
    novalidate
    @submit.prevent="submit"
    @keydown="onKeydown"
  >
    <header class="desk-create__head">
      <h2 class="desk-create__h">{{ t('pipelineTickets.create.title') }}</h2>
      <p class="desk-create__lead">{{ t('pipelineTickets.create.lead') }}</p>
    </header>

    <div
      class="desk-field desk-ai"
      data-test="desk-create-ai"
    >
      <span class="desk-field__label">
        <AppIcon name="magic" />
        {{ t('pipelineTickets.create.ai.label') }}
      </span>
      <div class="desk-ai__row">
        <el-input
          v-model="brief"
          type="textarea"
          :autosize="{ minRows: 1, maxRows: 4 }"
          :placeholder="t('pipelineTickets.create.ai.placeholder')"
          :aria-label="t('pipelineTickets.create.ai.label')"
          data-test="desk-create-brief"
        />
        <el-button
          :loading="filling"
          data-test="desk-create-fill"
          @click="fill"
        >
          {{ t('pipelineTickets.create.ai.fill') }}
        </el-button>
      </div>
      <span class="desk-field__hint">{{ t('pipelineTickets.create.ai.hint') }}</span>
      <el-alert
        v-if="differences"
        type="warning"
        :title="t('pipelineTickets.create.ai.differences')"
        closable
        data-test="desk-create-differences"
        @close="differences = null"
      >
        <ul class="desk-ai__differences">
          <li
            v-for="(d, i) in differences"
            :key="i"
          >
            {{ d }}
          </li>
        </ul>
      </el-alert>
    </div>

    <div
      v-if="sourceOptions.length > 1"
      class="desk-field"
    >
      <span class="desk-field__label">{{ t('pipelineTickets.create.source') }}</span>
      <el-radio-group
        v-model="form.source"
        size="small"
        :aria-label="t('pipelineTickets.create.source')"
        data-test="desk-create-source"
      >
        <el-radio-button
          v-for="opt in sourceOptions"
          :key="opt.value"
          :value="opt.value"
        >
          {{ opt.label }}
        </el-radio-button>
      </el-radio-group>
    </div>

    <label class="desk-field">
      <span class="desk-field__label">
        {{ t('pipelineTickets.fields.title') }}
        <span
          class="desk-field__req"
          aria-hidden="true"
        >
          *
        </span>
      </span>
      <el-input
        v-model="form.title"
        :placeholder="t('pipelineTickets.create.titlePlaceholder')"
        :aria-label="t('pipelineTickets.fields.title')"
        aria-required="true"
        :aria-invalid="tried && missingTitle"
        :aria-describedby="tried && missingTitle ? 'desk-create-title-error' : undefined"
        :class="{ 'is-invalid': tried && missingTitle }"
        data-test="desk-create-title"
      />
      <span
        v-if="tried && missingTitle"
        id="desk-create-title-error"
        class="desk-field__error"
        role="alert"
      >
        {{ t('pipelineTickets.create.titleRequired') }}
      </span>
    </label>

    <div class="desk-create__row">
      <div class="desk-field">
        <span class="desk-field__label">
          {{ t('pipelineTickets.fields.type') }}
          <span
            class="desk-field__req"
            aria-hidden="true"
          >
            *
          </span>
        </span>
        <TicketTypeMenu
          :type="form.ticketType"
          :options="typeNames"
          labelled
          :placeholder="t('pipelineTickets.create.typePlaceholder')"
          :invalid="tried && missingType"
          :describedby="tried && missingType ? 'desk-create-type-error' : undefined"
          test-id="desk-create-type"
          @change="form.ticketType = $event"
        />
        <span
          v-if="tried && missingType"
          id="desk-create-type-error"
          class="desk-field__error"
          role="alert"
        >
          {{ t('pipelineTickets.create.typeRequired') }}
        </span>
      </div>
      <div class="desk-field">
        <span class="desk-field__label">
          {{
            offersProjects
              ? t('pipelineTickets.target.modeLabel')
              : t('pipelineTickets.fields.repo')
          }}
        </span>
        <TicketTargetPicker
          :target="target"
          :source="form.source"
          :label="t('pipelineTickets.fields.repo')"
          :placeholder="t('pipelineTickets.create.repoPlaceholder')"
          draft
          test-id="desk-create"
          @change="setTarget"
        />
        <span
          v-if="form.project === ''"
          class="desk-field__hint"
        >
          {{ t('pipelineTickets.create.repoHint') }}
        </span>
        <span
          v-if="tried && missingLine"
          class="desk-field__error"
          role="alert"
          data-test="desk-create-line-error"
        >
          {{ t('pipelineTickets.target.lineRequired') }}
        </span>
      </div>
    </div>

    <div class="desk-field">
      <span class="desk-field__label">{{ t('pipelineTickets.fields.description') }}</span>
      <el-input
        v-model="form.description"
        type="textarea"
        :autosize="{ minRows: 6, maxRows: 18 }"
        :placeholder="t('pipelineTickets.create.descriptionPlaceholder')"
        :aria-label="t('pipelineTickets.fields.description')"
        data-test="desk-create-description"
      />
      <span class="desk-create__tools">
        <DraftTranslate
          :texts="prose"
          @update:texts="applyProse"
        />
      </span>
    </div>

    <label class="desk-field">
      <span class="desk-field__label">{{ t('pipelineTickets.fields.requirement') }}</span>
      <el-input
        v-model="form.requirementRef"
        :maxlength="REQUIREMENT_REF_MAX"
        show-word-limit
        :placeholder="t('pipelineTickets.create.requirementPlaceholder')"
        :aria-label="t('pipelineTickets.fields.requirement')"
      />
    </label>

    <div class="desk-field desk-create__files">
      <span class="desk-field__label">
        {{ t('pipelineTickets.fields.files') }}
        <span class="desk-field__optional">{{ t('pipelineTickets.create.optional') }}</span>
      </span>
      <el-upload
        variant="multiple"
        :auto-upload="false"
        :max-size="maxFileMb"
        :tip="
          t('pipelineTickets.create.filesTip', {
            max: MAX_FILES,
            limit: formatFileSize(MAX_FILE_BYTES),
          })
        "
        :validate="validate"
        data-test="desk-create-files"
        @change="onPick"
      >
        <template #item="{ file, remove }">
          <el-tag
            closable
            round
            size="small"
            data-test="desk-create-file"
            @close="unpick(file, remove)"
          >
            {{ file.name }}
          </el-tag>
        </template>
      </el-upload>
    </div>

    <footer class="desk-create__actions">
      <span class="desk-create__hint">{{ t('pipelineTickets.create.language') }}</span>
      <el-button
        type="default"
        data-test="desk-create-cancel"
        @click="emit('cancel')"
      >
        {{ t('pipelineTickets.cancel') }}
      </el-button>
      <el-button
        type="primary"
        native-type="submit"
        :loading="submitting"
        data-test="desk-create-submit"
      >
        {{ t('pipelineTickets.create.submit') }}
      </el-button>
    </footer>
  </form>
</template>

<style scoped>
  .desk-create {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    max-width: 44rem;
  }

  .desk-create__head {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
  }

  .desk-create__h {
    margin: 0;
    color: var(--el-text-color-primary);
    font-size: 1.375rem;
    font-weight: 700;
  }

  .desk-create__lead {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.875rem;
  }

  /* The AI's way in, set apart as the one optional shortcut on the form. */
  .desk-ai {
    padding: var(--spacing-sm-large);
    border-radius: var(--radius-lg);
    background: var(--wb-menu-rail-bg);
  }

  .desk-ai .desk-field__label {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
  }

  .desk-ai__row {
    display: flex;
    align-items: flex-start;
    gap: var(--spacing-sm);
  }

  .desk-ai__row > :first-child {
    flex: 1 1 auto;
    min-width: 0;
  }

  .desk-ai__differences {
    margin: var(--spacing-xs) 0 0;
    padding-left: 1.15rem;
  }

  /* A low drop zone: files are optional here, the words are what matter. */
  .desk-create__files :deep(.el-upload-dragger) {
    min-height: 6rem;
  }

  .desk-create__tools {
    display: flex;
    justify-content: flex-end;
  }

  .desk-create__row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--spacing-md);
  }

  .desk-field {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
  }

  .desk-field :deep(.el-select) {
    width: 100%;
  }

  .desk-field__label {
    color: var(--el-text-color-secondary);
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .desk-field__optional {
    margin-left: var(--spacing-xs);
    color: var(--el-text-color-placeholder);
    font-weight: 400;
  }

  .desk-field__req {
    color: var(--el-color-danger);
  }

  .desk-field__hint {
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }

  .desk-field__error {
    color: var(--el-color-danger);
    font-size: 0.75rem;
  }

  .is-invalid {
    --el-input-border-color: var(--el-color-danger);
  }

  .desk-create__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--spacing-sm);
    padding-top: var(--spacing-sm-large);
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .desk-create__hint {
    margin-right: auto;
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }

  @media (max-width: 640px) {
    .desk-create__row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
