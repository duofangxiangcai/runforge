<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, reactive, ref, toRef, watch } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import AdvisorPanel from '@/advisors/components/AdvisorPanel.vue'
  import AdvisorReviewDialog from '@/advisors/components/AdvisorReviewDialog.vue'
  import AdvisorRunningDialog from '@/advisors/components/AdvisorRunningDialog.vue'
  import type { AdvisorState } from '@/advisors/contract'
  import { ACCEPT_STATUSES, acceptGate, type AcceptGate } from '@/advisors/panelState'
  import TicketDeskComments from '@/pipeline/components/TicketDeskComments.vue'
  import TicketDeskRuns from '@/pipeline/components/TicketDeskRuns.vue'
  import TicketFiles from '@/pipeline/components/TicketFiles.vue'
  import TicketInlineText from '@/pipeline/components/TicketInlineText.vue'
  import TicketTargetPicker from '@/pipeline/components/TicketTargetPicker.vue'
  import { targetOf, targetPatch, type TicketTarget } from '@/pipeline/ticketTarget'
  import TicketStatusMenu from '@/pipeline/components/TicketStatusMenu.vue'
  import TicketStatusPill from '@/pipeline/components/TicketStatusPill.vue'
  import TicketTypeMenu from '@/pipeline/components/TicketTypeMenu.vue'
  import { ticketTitle } from '@/pipeline/runRow'
  import { useAttachmentPreviews } from '@/pipeline/useAttachmentPreviews'
  import { useTicketPipeline } from '@/pipeline/useTicketPipeline'
  import { useTicketReading } from '@/pipeline/useTicketReading'
  import { saveBlob } from '@/relay/attachments'
  import { useTicketLabels } from '@/relay/components/ticketShared'
  import type { AgentOption, Attachment, RelayTicket, UpdateTicketPatch } from '@/relay/contract'
  import { descriptionText } from '@/relay/descriptionText'
  import { isLifecycleLocked } from '@/relay/lifecycle'
  import { ApiError } from '@/api'
  import { useRelayStore } from '@/stores/relay'
  import { createRequestSequence, detach } from '@/utils/asyncGuard'

  // One ticket, read and edited in place: where it can be opened (its tracker, the pipeline), its
  // title, the facts a person changes most (status, who has it, type, repository, requirement), its description and files, and the conversation on it.
  //
  // Every pick writes at once and says so; a refused write says why and leaves the ticket as it was.
  // Nothing here decides who may change what: that is the tracker's permission model.
  //
  // The page mounts one of these per ticket (keyed by id), so nothing a write or a search left behind
  // (a spinner, a failed lookup, a draft) carries over into the next ticket.
  const props = defineProps<{ ticket: RelayTicket; detailLoading: boolean }>()

  const store = useRelayStore()
  const i18n = useI18n()
  const { t } = i18n
  const { sourceLabel, statusLabel } = useTicketLabels()

  const ticketId = computed<string | null>(() => props.ticket.id)
  const {
    trackerUrl,
    runs,
    loading: runsLoading,
    error: runsError,
    reload: reloadRuns,
  } = useTicketPipeline(ticketId)
  const newestRun = computed(() => runs.value[0] ?? null)

  // ---- Reading ----------------------------------------------------------------------------------
  // The ticket in English as stored, or in another language on demand. Edits always open the stored
  // text; a Chinese reading is not editable at all (useTicketReading.ts).
  const { readLang, langOptions, translation, readingOnly, pick } = useTicketReading(
    toRef(props, 'ticket'),
  )

  const title = computed(
    () =>
      translation.value?.title ||
      (ticketTitle(props.ticket, String(i18n.locale)) ?? props.ticket.id),
  )
  const description = computed(() => descriptionText(props.ticket.description))
  const shownDescription = computed(() => translation.value?.description)

  // ---- Summary ----------------------------------------------------------------------------------
  // What the ticket asks for, pulled out of its description and comments by the model, in the
  // language being read. Asked for, never automatic: it spends a model call. It is a claim about one
  // body of text, so it goes away the moment that text (or the reading language) changes.
  const digestOpen = ref(false)
  const digest = computed(() =>
    digestOpen.value ? (store.digests[props.ticket.id] ?? null) : null,
  )
  const hasDigestSource = computed(
    () => description.value.trim() !== '' || props.ticket.comments.length > 0,
  )
  const digestSubject = computed(() =>
    [
      readLang.value,
      props.ticket.description,
      ...props.ticket.comments.map((c) => `${c.id}:${c.text}`),
    ].join('\u0000'),
  )
  watch(digestSubject, () => (digestOpen.value = false))

  async function askDigest() {
    const subject = digestSubject.value
    try {
      await store.digest(props.ticket.id, readLang.value)
      // Asked about other text (a language picked, a comment posted meanwhile): not shown.
      if (digestSubject.value === subject) digestOpen.value = true
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('pipelineTickets.digest.failed'))
    }
  }

  // ---- Writes -----------------------------------------------------------------------------------
  const saving = reactive<Record<string, boolean>>({})

  function saveErrorMessage(e: unknown): string {
    if (e instanceof ApiError && e.status === 409) return t('pipelineTickets.changedMeanwhile')
    return e instanceof Error ? e.message : t('pipelineTickets.saveFailed')
  }

  async function write(field: string, run: () => Promise<unknown>): Promise<void> {
    saving[field] = true
    try {
      await run()
      ElMessage.success(t('pipelineTickets.saved'))
    } catch (e) {
      // The store has already re-read the ticket on a 409; this only says why the edit did not land.
      ElMessage.error(saveErrorMessage(e))
    } finally {
      saving[field] = false
    }
  }

  // One field of the requirement core. Re-picking the value the ticket holds is not an edit: a select
  // emits its bound value back as it mounts.
  function patch(field: keyof UpdateTicketPatch, value: string): void {
    const tk = props.ticket
    const held = field === 'title' ? tk.title.en : tk[field as keyof RelayTicket]
    if (held === value) return
    detach(
      write(field, () =>
        store.update({ id: tk.id, modified: tk.modified, patch: { [field]: value } }),
      ),
    )
  }

  // ---- Status and type ------------------------------------------------------------------------
  // The source's own vocabularies; each menu offers the value the ticket holds even when the
  // vocabulary is not known yet or never listed it.
  const statuses = computed(() => store.statusesBySource[props.ticket.source] ?? store.statuses)
  const typeNames = computed(() =>
    (store.ticketTypesBySource[props.ticket.source] ?? store.ticketTypes).map((o) => o.name),
  )

  // The two end states take a ticket out of the live inbox, so they ask first; every other status is
  // undone by picking again.
  const CONFIRMED = new Set(['Done', 'Cancelled'])

  async function setStatus(next: string) {
    const tk = props.ticket
    if (!next || next === tk.status) return
    if (CONFIRMED.has(next)) {
      try {
        await ElMessageBox.confirm(
          t('pipelineTickets.statusConfirm', { status: statusLabel(next) }),
          t('pipelineTickets.statusConfirmTitle'),
          {
            confirmButtonText: t('pipelineTickets.statusConfirmOk', { status: statusLabel(next) }),
            cancelButtonText: t('pipelineTickets.cancel'),
          },
        )
      } catch {
        return
      }
    }
    if (ACCEPT_STATUSES.includes(next)) {
      const gate = acceptGate(advisorState.value)
      if (gate.kind !== 'none') {
        acceptAsk.value = { gate, status: next }
        acceptDialogOpen.value = true
        return
      }
    }
    await write('status', () => store.setStatus({ id: tk.id, status: next }))
  }

  // ---- Investigation at accept ------------------------------------------------------------------
  // An accept status asks first while the investigator has something to say about the ticket (a run
  // in flight, or suggestions nobody committed): the dialogs in `advisors/components/`. They read
  // the state the panel below last read, so without an investigation, with the agent off or with a
  // run that ended without an answer, the status is written above exactly as before.
  const advisorState = ref<AdvisorState | null>(null)
  const acceptAsk = ref<{ gate: Exclude<AcceptGate, { kind: 'none' }>; status: string } | null>(
    null,
  )
  const acceptDialogOpen = ref(false)

  function acceptAsked() {
    const ask = acceptAsk.value
    if (!ask) return
    const id = props.ticket.id
    detach(write('status', () => store.setStatus({ id, status: ask.status })))
  }

  // The status shown may be stale (another person, the pipeline); reading the ticket again as the
  // picker opens makes the pick start from what the tracker holds.
  function onStatusOpen() {
    detach(store.refreshSelected())
  }

  // ---- Repository -------------------------------------------------------------------------------
  // Frozen once the ticket is accepted: by then its run has been created with the repository on it,
  // and a later edit would move nothing while looking like it did.
  const repoLocked = computed(() => isLifecycleLocked(props.ticket.status))

  // A ticket names a repository or a workbench project with its line (design record 2026-11-04,
  // §5.1). A pick is written as one patch of the fields it changes, so moving from a repository to a
  // project clears the repository in the same write, and a repo-named pick writes the repository
  // alone, as it always did. The lock above holds all three; the server holds it too.
  const target = computed(() => targetOf(props.ticket))
  const namesProject = computed(() => target.value.project !== '')
  const offersProjects = computed(
    () => store.projectsFor(props.ticket.source).length > 0 || namesProject.value,
  )
  const projectText = computed(() =>
    target.value.line
      ? t('pipelineTickets.target.projectWithLine', {
          project: target.value.project,
          line: target.value.line,
        })
      : target.value.project,
  )

  function patchTarget(next: TicketTarget): void {
    const tk = props.ticket
    const patch = targetPatch(target.value, next)
    if (Object.keys(patch).length === 0) return
    detach(write('repo', () => store.update({ id: tk.id, modified: tk.modified, patch })))
  }

  // ---- Assignees --------------------------------------------------------------------------------
  // Jira holds one assignee, the other sources a roster. Picks collect in a draft that is written
  // when the dropdown closes or a person is taken off, so a run of picks is one write, not several
  // racing each other.
  const singleAssignee = computed(() => props.ticket.source === 'jira')
  const agentOptions = ref<AgentOption[]>([])
  const agentNames = ref<Record<string, string>>({})
  const agentsLoading = ref(false)
  const agentsFailed = ref(false)
  const agentSeq = createRequestSequence()

  async function searchAgents(q: string) {
    const token = agentSeq.begin()
    agentsLoading.value = true
    try {
      const hits = await store.searchAgents(q, props.ticket.source)
      if (!agentSeq.isCurrent(token)) return
      agentsFailed.value = false
      agentOptions.value = hits
      for (const a of hits) agentNames.value[a.value] = a.description || a.value
    } catch {
      if (agentSeq.isCurrent(token)) {
        agentOptions.value = []
        agentsFailed.value = true
      }
    } finally {
      if (agentSeq.isCurrent(token)) agentsLoading.value = false
    }
  }

  const personName = (id: string) => agentNames.value[id] ?? id

  const assigneeDraft = ref<{ id: string; users: string[] } | null>(null)
  const assignees = computed<string[]>(() => assigneeDraft.value?.users ?? props.ticket.assignees)
  // What the assignee select answered, as a list: a multi-select's list, a single select's one
  // person, or nobody.
  function usersOf(next: string | string[]): string[] {
    if (Array.isArray(next)) return next
    return next ? [next] : []
  }
  const assigneeModel = computed<string | string[]>({
    get: () => (singleAssignee.value ? (assignees.value[0] ?? '') : assignees.value),
    set: (next) => {
      const users = usersOf(next)
      assigneeDraft.value = { id: props.ticket.id, users }
      if (singleAssignee.value) flushAssignees()
    },
  })
  // Jira's one assignee is taken off by picking nobody: the select cannot be cleared, so "nobody" is
  // an option of its own there.
  const assigneeChoices = computed(() => {
    const known = new Map(agentOptions.value.map((a) => [a.value, a.description || a.value]))
    for (const id of assignees.value) if (!known.has(id)) known.set(id, personName(id))
    const people = [...known].map(([value, label]) => ({ value, label }))
    return singleAssignee.value
      ? [{ value: '', label: t('pipelineTickets.fields.nobody') }, ...people]
      : people
  })

  function flushAssignees() {
    const draft = assigneeDraft.value
    if (!draft) return
    assigneeDraft.value = null
    const held = store.tickets.find((tk) => tk.id === draft.id)?.assignees ?? []
    const same = held.length === draft.users.length && held.every((u) => draft.users.includes(u))
    if (same) return
    detach(write('assignees', () => store.setAssignees({ id: draft.id, assignees: draft.users })))
  }

  function onAssigneesOpen(open: boolean) {
    if (open) detach(searchAgents(''))
    else flushAssignees()
  }

  // Picks still in the draft when another ticket opens are written to the ticket they were made on.
  onBeforeUnmount(flushAssignees)

  // ---- Files ------------------------------------------------------------------------------------
  const previews = useAttachmentPreviews(toRef(props, 'ticket'))

  async function download(a: Attachment) {
    try {
      saveBlob(await store.downloadAttachment(props.ticket.id, a.name), a.fileName)
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('pipelineTickets.downloadFailed'))
    }
  }

  const trackerLabel = computed(() =>
    t('pipelineTickets.openIn', { tracker: sourceLabel(props.ticket.source) }),
  )
</script>

<template>
  <article
    class="desk-detail"
    :aria-label="title"
    data-test="desk-detail"
  >
    <header class="desk-detail__head">
      <div class="desk-detail__ident">
        <TicketTypeMenu
          :type="ticket.ticketType"
          :options="typeNames"
          :saving="!!saving.ticketType"
          @change="patch('ticketType', $event)"
        />
        <span
          class="desk-detail__id"
          data-test="desk-detail-id"
        >
          {{ ticket.id }}
        </span>
        <span class="desk-detail__source">{{ sourceLabel(ticket.source) }}</span>
      </div>
      <TicketStatusMenu
        :status="ticket.status"
        :options="statuses"
        :saving="!!saving.status"
        @change="(next: string) => detach(setStatus(next))"
        @open="onStatusOpen"
      />
      <!-- The workflow's stage, read-only: the workflow sets it, people set the status beside it. -->
      <TicketStatusPill
        v-if="ticket.flowStatus"
        :status="ticket.flowStatus"
        data-test="desk-detail-stage"
      />
    </header>

    <TicketInlineText
      :key="`title-${ticket.id}`"
      class="desk-detail__title"
      :value="ticket.title.en"
      :label="t('pipelineTickets.fields.title')"
      :saving="saving.title"
      :readonly="readingOnly"
      data-test="desk-title"
      @save="patch('title', $event)"
    >
      <h2 class="desk-detail__h">{{ title }}</h2>
    </TicketInlineText>

    <nav
      class="desk-detail__jumps"
      :aria-label="t('pipelineTickets.jumps')"
    >
      <a
        v-if="trackerUrl"
        class="desk-jump"
        :href="trackerUrl"
        target="_blank"
        rel="noopener noreferrer"
        data-test="desk-open-tracker"
      >
        <AppIcon name="external-link-alt" />
        {{ trackerLabel }}
      </a>
      <RouterLink
        v-if="newestRun"
        class="desk-jump desk-jump--primary"
        :to="{ name: 'pipeline-run', params: { id: newestRun.runId } }"
        data-test="desk-open-run"
      >
        <AppIcon name="stream" />
        {{ t('pipelineTickets.openRun', { id: newestRun.ticketRef }) }}
      </RouterLink>
      <span
        v-else
        class="desk-jump is-disabled"
        :title="t('pipelineTickets.runs.none')"
        data-test="desk-open-run-none"
      >
        <AppIcon name="stream" />
        {{ t('pipelineTickets.notInPipeline') }}
      </span>
      <fieldset
        class="desk-read"
        :aria-label="t('pipelineTickets.read.label')"
        data-test="desk-read"
      >
        <span
          class="desk-read__label"
          aria-hidden="true"
        >
          {{ t('pipelineTickets.read.label') }}
        </span>
        <el-button
          v-for="option in langOptions"
          :key="option.value"
          link
          :color="readLang === option.value ? 'primary' : 'dark'"
          class="desk-read__lang"
          :class="{ 'is-on': readLang === option.value }"
          :aria-pressed="readLang === option.value"
          :disabled="store.translating"
          :data-test="`desk-read-${option.value}`"
          @click="pick(option.value)"
        >
          {{ option.label }}
        </el-button>
      </fieldset>
    </nav>
    <p
      v-if="translation"
      class="desk-detail__reading"
      data-test="desk-reading-hint"
    >
      <AppIcon name="language" />
      {{ readingOnly ? t('pipelineTickets.read.readOnly') : t('pipelineTickets.read.translated') }}
    </p>

    <section class="desk-detail__block desk-detail__block--pipeline">
      <h3 class="desk-detail__label">{{ t('pipelineTickets.runs.title') }}</h3>
      <TicketDeskRuns
        :runs="runs"
        :loading="runsLoading"
        :error="runsError"
        :ticket="ticket.id"
        @retry="reloadRuns"
      />
    </section>

    <!-- The ticket investigator: read-only suggestions a person decides before intake. -->
    <section class="desk-detail__block">
      <AdvisorPanel
        :key="ticket.id"
        :ticket-ref="ticket.id"
        @state-changed="(s: AdvisorState) => (advisorState = s)"
      />
      <AdvisorReviewDialog
        v-if="acceptAsk?.gate.kind === 'review'"
        v-model="acceptDialogOpen"
        :run="acceptAsk.gate.run"
        :rows="acceptAsk.gate.rows"
        :questions="acceptAsk.gate.questions"
        :stale="acceptAsk.gate.stale"
        @accept="acceptAsked"
      />
      <AdvisorRunningDialog
        v-else-if="acceptAsk?.gate.kind === 'running'"
        v-model="acceptDialogOpen"
        :run="acceptAsk.gate.run"
        :budget-ms="acceptAsk.gate.budgetMs"
        @accept="acceptAsked"
      />
    </section>

    <dl class="desk-props">
      <dt>{{ t('pipelineTickets.fields.assignees') }}</dt>
      <dd class="desk-props__assignees">
        <el-select
          v-model="assigneeModel"
          :multiple="!singleAssignee"
          collapse-tags
          collapse-tags-tooltip
          filterable
          remote
          remote-show-suffix
          :remote-method="searchAgents"
          :loading="agentsLoading || saving.assignees"
          :placeholder="t('pipelineTickets.fields.nobody')"
          :no-data-text="
            agentsFailed ? t('pipelineTickets.agentsFailed') : t('pipelineTickets.noAgents')
          "
          :aria-label="t('pipelineTickets.fields.assignees')"
          :clearable="false"
          data-test="desk-assignees"
          @visible-change="onAssigneesOpen"
          @remove-tag="flushAssignees"
        >
          <el-option
            v-for="opt in assigneeChoices"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
        <!-- Who can be picked is the tracker's roster (ERPNext's HD Agents, Jira's users, the
             Workbench's accounts for its own tickets), not every Workbench login. -->
        <p
          class="desk-props__hint"
          data-test="desk-assignees-from"
        >
          {{ t('pipelineTickets.assigneesFrom', { tracker: sourceLabel(ticket.source) }) }}
        </p>
      </dd>
      <dt>
        {{
          namesProject
            ? t('pipelineTickets.target.projectLabel')
            : offersProjects && !repoLocked
              ? t('pipelineTickets.target.modeLabel')
              : t('pipelineTickets.fields.repo')
        }}
      </dt>
      <dd class="desk-props__repo">
        <span
          v-if="repoLocked && namesProject"
          class="desk-props__text"
          :title="t('pipelineTickets.target.projectLocked')"
          data-test="desk-project-text"
        >
          <AppIcon
            name="lock"
            class="desk-props__lock"
          />
          {{ projectText }}
        </span>
        <span
          v-else-if="repoLocked"
          class="desk-props__text"
          :title="t('pipelineTickets.repoLocked')"
          data-test="desk-repo-text"
        >
          <AppIcon
            name="lock"
            class="desk-props__lock"
          />
          {{ ticket.repo || t('pipelineTickets.fields.noRepo') }}
        </span>
        <TicketTargetPicker
          v-else
          :target="target"
          :source="ticket.source"
          :label="t('pipelineTickets.fields.repo')"
          :placeholder="t('pipelineTickets.fields.noRepo')"
          :loading="saving.repo"
          @change="patchTarget"
        />
      </dd>
      <dt>{{ t('pipelineTickets.fields.requirement') }}</dt>
      <dd>
        <TicketInlineText
          :key="`req-${ticket.id}`"
          :value="ticket.requirementRef"
          :label="t('pipelineTickets.fields.requirement')"
          :placeholder="t('pipelineTickets.fields.noRequirement')"
          :saving="saving.requirementRef"
          allow-empty
          @save="patch('requirementRef', $event)"
        />
      </dd>
    </dl>

    <section class="desk-detail__block">
      <div class="desk-detail__label-row">
        <h3 class="desk-detail__label">{{ t('pipelineTickets.fields.description') }}</h3>
        <el-button
          link
          type="primary"
          :loading="store.digesting"
          :disabled="store.digesting || !hasDigestSource"
          :title="hasDigestSource ? undefined : t('pipelineTickets.digest.empty')"
          data-test="desk-digest"
          @click="askDigest"
        >
          <AppIcon name="magic" />
          {{ t('pipelineTickets.digest.ask') }}
        </el-button>
      </div>
      <aside
        v-if="digest"
        class="desk-digest"
        :aria-label="t('pipelineTickets.digest.heading')"
        data-test="desk-digest-box"
      >
        <div class="desk-digest__head">
          <h4 class="desk-digest__h">{{ t('pipelineTickets.digest.heading') }}</h4>
          <el-button
            icon="times"
            color="text"
            size="small"
            :aria-label="t('pipelineTickets.digest.close')"
            :title="t('pipelineTickets.digest.close')"
            @click="digestOpen = false"
          />
        </div>
        <p class="desk-digest__headline">{{ digest.headline }}</p>
        <ol
          v-if="digest.todos.length"
          class="desk-digest__todos"
        >
          <li
            v-for="(todo, i) in digest.todos"
            :key="i"
          >
            {{ todo }}
          </li>
        </ol>
        <p
          v-else
          class="desk-digest__none"
        >
          {{ t('pipelineTickets.digest.noTodos') }}
        </p>
      </aside>
      <TicketInlineText
        :key="`desc-${ticket.id}`"
        class="desk-detail__description"
        :value="description"
        :shown="shownDescription"
        :readonly="readingOnly"
        :label="t('pipelineTickets.fields.description')"
        :placeholder="t('pipelineTickets.fields.noDescription')"
        multiline
        allow-empty
        :saving="saving.description"
        data-test="desk-description"
        @save="patch('description', $event)"
      />
    </section>

    <section
      v-if="ticket.attachments.length"
      class="desk-detail__block"
    >
      <h3 class="desk-detail__label">{{ t('pipelineTickets.fields.files') }}</h3>
      <TicketFiles
        :files="ticket.attachments"
        :previews="previews"
        data-test="desk-files"
        @download="download"
      />
    </section>

    <el-alert
      v-if="store.detailErrors[ticket.id]"
      type="error"
      :closable="false"
      :title="t('pipelineTickets.detailFailed')"
      data-test="desk-detail-error"
    >
      {{ store.detailErrors[ticket.id] }}
      <el-button
        link
        type="primary"
        :disabled="detailLoading"
        data-test="desk-detail-retry"
        @click="detach(store.retryDetail(ticket.id))"
      >
        {{ t('pipelineTickets.retry') }}
      </el-button>
    </el-alert>

    <TicketDeskComments
      class="desk-detail__comments"
      :ticket="ticket"
      :translation="translation"
      :previews="previews"
      :loading="detailLoading"
      @download="download"
    />
  </article>
</template>

<style scoped>
  .desk-detail {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-lg-minus);
    min-width: 0;
  }

  .desk-detail__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm) var(--spacing-md);
  }

  .desk-detail__ident {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    min-width: 0;
  }

  .desk-detail__id {
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--el-text-color-primary);
  }

  .desk-detail__source {
    padding: 0 0.45rem;
    border: 1px solid var(--el-border-color);
    border-radius: var(--radius-base);
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    line-height: 1.5;
  }

  .desk-detail__jumps {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
  }

  /* The two ways out of the page. Links, not buttons: they go somewhere, so a middle click opens a
     tab and a screen reader announces a link. */
  .desk-jump {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
    padding: 0.3rem 0.75rem;
    border: 1px solid var(--el-border-color);
    border-radius: 999px;
    background: var(--el-bg-color);
    color: var(--el-text-color-regular);
    font-size: 0.8125rem;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
    transition:
      border-color 0.15s,
      color 0.15s,
      background-color 0.15s;
  }

  .desk-jump:hover {
    border-color: var(--el-color-primary);
    color: var(--el-color-primary);
  }

  .desk-jump:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .desk-jump--primary {
    border-color: var(--el-color-primary);
    background: var(--el-color-primary);
    color: var(--color-white);
  }

  .desk-jump--primary:hover {
    background: var(--el-color-primary-light-3);
    color: var(--color-white);
  }

  .desk-jump.is-disabled {
    border-style: dashed;
    color: var(--el-text-color-placeholder);
    cursor: default;
  }

  .desk-jump.is-disabled:hover {
    border-color: var(--el-border-color);
  }

  /* The reading language, at the end of the row of ways out: it governs the whole ticket. */
  .desk-read {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
    min-width: 0;
    margin: 0 0 0 auto;
    padding: 0;
    border: 0;
  }

  .desk-read__label {
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
  }

  .desk-read__lang.is-on {
    font-weight: 700;
  }

  .desk-detail__reading {
    display: flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
    margin: calc(var(--spacing-sm) * -1) 0 0;
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
  }

  .desk-detail__label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm);
  }

  /* The summary sits above the description it reads: a reading aid, with the description staying the
     record. Set no larger than the text it summarises. */
  .desk-digest {
    padding: var(--spacing-sm) var(--spacing-sm-large);
    border-left: 3px solid var(--el-color-primary);
    border-radius: var(--radius-base);
    background: var(--el-fill-color-light);
    color: var(--el-text-color-regular);
    font-size: 0.875rem;
    line-height: 1.5;
  }

  .desk-digest__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm);
  }

  .desk-digest__h {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    font-weight: 700;
  }

  .desk-digest__headline {
    margin: var(--spacing-xxs) 0 0;
    color: var(--el-text-color-primary);
    font-weight: 600;
  }

  .desk-digest__todos {
    margin: var(--spacing-xs) 0 0;
    padding-left: 1.25rem;
  }

  .desk-digest__todos li + li {
    margin-top: var(--spacing-xxs);
  }

  .desk-digest__none {
    margin: var(--spacing-xs) 0 0;
    color: var(--el-text-color-secondary);
    font-size: 0.8125rem;
  }

  .desk-detail__h {
    margin: 0;
    color: var(--el-text-color-primary);
    font-size: 1.375rem;
    font-weight: 700;
    line-height: 1.3;
    overflow-wrap: anywhere;
  }

  .desk-detail__block {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
  }

  .desk-detail__label {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.8125rem;
    font-weight: 600;
  }

  /* The pipeline block is where the page is headed, so it sits on the brand's own soft surface. */
  .desk-detail__block--pipeline {
    padding: var(--spacing-sm-large);
    border-radius: var(--radius-lg);
    background: var(--wb-menu-rail-bg);
  }

  /* The facts as a compact table: a label column as wide as its longest label, each control only as
     wide as what it holds. */
  .desk-props {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    align-items: center;
    gap: var(--spacing-sm) var(--spacing-md);
    margin: 0;
  }

  .desk-props dt {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.8125rem;
    font-weight: 600;
  }

  .desk-props dd {
    margin: 0;
    min-width: 0;
  }

  .desk-props__assignees :deep(.el-select) {
    width: min(100%, 22rem);
  }

  .desk-props__hint {
    margin: var(--spacing-xxs) 0 0;
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }

  .desk-props__repo {
    max-width: 26rem;
  }

  .desk-props__text {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xs-plus);
    color: var(--el-text-color-regular);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .desk-props__lock {
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }

  .desk-props dd :deep(.inline-text__value),
  .desk-props dd :deep(.inline-text__empty) {
    font-size: 0.875rem;
  }

  .desk-detail__description {
    color: var(--el-text-color-regular);
    font-size: 0.875rem;
    line-height: 1.6;
  }

  .desk-detail__comments {
    padding-top: var(--spacing-md);
    border-top: 1px solid var(--el-border-color-lighter);
  }

  @media (max-width: 640px) {
    .desk-props {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .desk-jump {
      transition: none;
    }
  }
</style>
