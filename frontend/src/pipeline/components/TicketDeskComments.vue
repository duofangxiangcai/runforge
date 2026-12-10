<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, nextTick, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import TicketAvatar from '@/pipeline/components/TicketAvatar.vue'
  import TicketFiles from '@/pipeline/components/TicketFiles.vue'
  import { stampLabel } from '@/pipeline/ticketDesk'
  import { formatFileSize } from '@/relay/attachments'
  import DraftTranslate from '@/pipeline/components/DraftTranslate.vue'
  import { maxFileMb, useValidatePick, type PickedEntry } from '@/relay/components/ticketShared'
  import type {
    Attachment,
    RelayTicket,
    TicketActivity,
    TicketComment,
    TicketTranslation,
  } from '@/relay/contract'
  import { useAuthStore } from '@/stores/auth'
  import { useRelayStore } from '@/stores/relay'

  // What happened on the ticket, oldest first like a conversation: what people wrote, and (unless the
  // reader turns them off) what changed, such as a status. Then the box to add to it, with files. A
  // comment is posted as written: the server refuses Chinese and says so, and the translate button
  // turns a draft into English or German first.
  const props = defineProps<{
    ticket: RelayTicket
    loading: boolean
    // The ticket as read in another language, when it is; a comment without a rendering of its own
    // (one posted since) reads as written.
    translation?: TicketTranslation | null
    previews: Record<string, string>
  }>()
  const emit = defineEmits<{ download: [attachment: Attachment] }>()

  const store = useRelayStore()
  const auth = useAuthStore()
  const { t } = useI18n()
  const validatePick = useValidatePick()

  const draft = ref('')
  const files = ref<File[]>([])
  // Bumped after a post so the file picker forgets what it held.
  const pickerNonce = ref(0)
  const posting = ref(false)
  const list = ref<HTMLElement | null>(null)

  // Whether the changes are drawn between the comments. On by default: a status that changed by
  // itself is what a reader most needs to see. Kept while the page is open, not per ticket.
  const showChanges = ref(true)

  const comments = computed(() => props.ticket.comments)

  type Entry =
    | { kind: 'comment'; key: string; at: string; comment: TicketComment }
    | { kind: 'change'; key: string; at: string; change: TicketActivity }

  // The tracker's stamps are zero-padded, so they sort as text in the order they happened. Keys carry
  // the kind: the two id spaces are the tracker's and may overlap.
  const entries = computed<Entry[]>(() =>
    [
      ...comments.value.map((c) => ({
        kind: 'comment' as const,
        key: `c:${c.id}`,
        at: c.at,
        comment: c,
      })),
      ...(showChanges.value
        ? props.ticket.activity.map((a) => ({
            kind: 'change' as const,
            key: `a:${a.id}`,
            at: a.at,
            change: a,
          }))
        : []),
    ].sort((a, b) => a.at.localeCompare(b.at)),
  )

  const textOf = (c: TicketComment) => props.translation?.comments[c.id] ?? c.text
  // Comments posted before the tracker recorded an author carry neither name nor id.
  const authorOf = (c: TicketComment) =>
    c.authorName || c.author || t('pipelineTickets.comments.unknownAuthor')

  // The draft and its files belong to the ticket they were made on.
  watch(
    () => props.ticket.id,
    () => {
      draft.value = ''
      files.value = []
    },
  )

  // The picker reports each file as it is added; removing one is the chip's job, so the picker's own
  // list is never read back (it would bring a removed file back).
  function onPick(file: PickedEntry) {
    if (file.raw && !files.value.includes(file.raw)) files.value = [...files.value, file.raw]
  }
  const validate = (file: File) => validatePick(file, files.value)

  function unpick(file: File) {
    files.value = files.value.filter((f) => f !== file)
  }

  async function post() {
    const user = auth.currentUser
    const text = draft.value.trim()
    if (!user || !text || posting.value) return
    posting.value = true
    try {
      const { failedAttachments } = await store.postThread(
        {
          id: props.ticket.id,
          side: user.side,
          author: user.username,
          source: 'user',
          lang: 'en',
          text,
        },
        files.value,
      )
      draft.value = ''
      files.value = []
      pickerNonce.value += 1
      // The comment is posted by the time a file can fail, so the files are named, not thrown.
      if (failedAttachments.length) {
        ElMessage.warning(
          t('pipelineTickets.comments.filesFailed', {
            files: failedAttachments.map((f) => f.fileName).join(', '),
          }),
        )
      } else {
        ElMessage.success(t('pipelineTickets.comments.posted'))
      }
      await nextTick()
      list.value?.lastElementChild?.scrollIntoView({ block: 'nearest' })
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : t('pipelineTickets.saveFailed'))
    } finally {
      posting.value = false
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void post()
    }
  }
</script>

<template>
  <section
    class="desk-comments"
    data-test="desk-comments"
  >
    <div class="desk-comments__head">
      <h3 class="desk-comments__title">
        {{ t('pipelineTickets.comments.title') }}
        <span
          v-if="comments.length"
          class="desk-comments__count"
        >
          {{ comments.length }}
        </span>
      </h3>
      <el-switch
        v-if="ticket.activity.length"
        v-model="showChanges"
        :left-label="t('pipelineTickets.comments.showChanges')"
        data-test="desk-show-changes"
      />
    </div>

    <p
      v-if="loading && entries.length === 0"
      class="desk-comments__note"
    >
      {{ t('pipelineTickets.comments.loading') }}
    </p>
    <p
      v-else-if="entries.length === 0"
      class="desk-comments__note"
      data-test="desk-comments-none"
    >
      {{ t('pipelineTickets.comments.none') }}
    </p>
    <ol
      v-else
      ref="list"
      class="desk-comments__list"
    >
      <li
        v-for="entry in entries"
        :key="entry.key"
        :class="entry.kind === 'comment' ? 'desk-comment' : 'desk-change'"
        :data-test="entry.kind === 'comment' ? 'desk-comment' : 'desk-change'"
      >
        <template v-if="entry.kind === 'comment'">
          <TicketAvatar
            :person="entry.comment.author || authorOf(entry.comment)"
            :name="authorOf(entry.comment)"
            size="sm"
          />
          <div class="desk-comment__body">
            <div class="desk-comment__meta">
              <span class="desk-comment__author">{{ authorOf(entry.comment) }}</span>
              <time class="desk-comment__at">{{ stampLabel(entry.comment.at) }}</time>
              <AppIcon
                v-if="entry.comment.pinned"
                name="thumbtack"
                class="desk-comment__pin"
                :title="t('pipelineTickets.comments.pinned')"
              />
            </div>
            <p class="desk-comment__text">{{ textOf(entry.comment) }}</p>
            <TicketFiles
              v-if="entry.comment.attachments.length"
              class="desk-comment__files"
              :files="entry.comment.attachments"
              :previews="previews"
              @download="emit('download', $event)"
            />
          </div>
        </template>
        <template v-else>
          <span
            class="desk-change__dot"
            aria-hidden="true"
          />
          <p class="desk-change__text">
            <span class="desk-change__who">{{ entry.change.actorName || entry.change.actor }}</span>
            <span
              v-if="entry.change.bySystem"
              class="desk-change__system"
            >
              {{ t('pipelineTickets.comments.automatic') }}
            </span>
            {{ entry.change.action }}
            <time class="desk-comment__at">{{ stampLabel(entry.change.at) }}</time>
          </p>
        </template>
      </li>
    </ol>

    <div
      class="desk-comments__composer"
      @keydown="onKeydown"
    >
      <el-input
        v-model="draft"
        type="textarea"
        :autosize="{ minRows: 2, maxRows: 8 }"
        :placeholder="t('pipelineTickets.comments.placeholder')"
        :aria-label="t('pipelineTickets.comments.placeholder')"
        data-test="desk-comment-draft"
      />
      <ul
        v-if="files.length"
        class="desk-comments__picked"
        :aria-label="t('pipelineTickets.comments.files')"
      >
        <li
          v-for="f in files"
          :key="f.name + f.size"
        >
          <el-tag
            closable
            round
            size="small"
            data-test="desk-comment-file"
            @close="unpick(f)"
          >
            {{ f.name }} · {{ formatFileSize(f.size) }}
          </el-tag>
        </li>
      </ul>
      <div class="desk-comments__send">
        <el-upload
          :key="pickerNonce"
          variant="icon"
          icon-color="default"
          :auto-upload="false"
          :max-size="maxFileMb"
          :validate="validate"
          :aria-label="t('pipelineTickets.comments.attach')"
          :title="t('pipelineTickets.comments.attach')"
          data-test="desk-comment-attach"
          @change="onPick"
        />
        <DraftTranslate
          :texts="{ comment: draft }"
          @update:texts="(next) => (draft = next.comment ?? draft)"
        />
        <span class="desk-comments__hint">{{ t('pipelineTickets.comments.hint') }}</span>
        <el-button
          type="primary"
          :loading="posting"
          :disabled="!draft.trim()"
          data-test="desk-comment-post"
          @click="post"
        >
          {{ t('pipelineTickets.comments.post') }}
        </el-button>
      </div>
    </div>
  </section>
</template>

<style scoped>
  .desk-comments {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm-large);
  }

  .desk-comments__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-sm);
  }

  .desk-comments__title {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--el-text-color-primary);
  }

  .desk-comments__count {
    padding: 0 0.45rem;
    border-radius: 999px;
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.5;
  }

  .desk-comments__note {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.85rem;
  }

  .desk-comments__list {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .desk-comment {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--spacing-sm-large);
  }

  .desk-comment__meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--spacing-sm);
  }

  .desk-comment__author {
    font-weight: 700;
    font-size: 0.85rem;
    color: var(--el-text-color-primary);
  }

  .desk-comment__at {
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }

  .desk-comment__pin {
    color: var(--el-color-warning);
    font-size: 0.75rem;
  }

  .desk-comment__text {
    margin: var(--spacing-xxs) 0 0;
    color: var(--el-text-color-regular);
    font-size: 0.875rem;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .desk-comment__files {
    margin-top: var(--spacing-xs);
  }

  /* A change is the tracker's bookkeeping: a dot where a face would be, and quieter text, so the eye
     lands on what people wrote. The dot sits in the avatar's column, centred under it. */
  .desk-change {
    display: grid;
    grid-template-columns: 1.5rem minmax(0, 1fr);
    align-items: baseline;
    gap: var(--spacing-sm-large);
  }

  .desk-change__dot {
    justify-self: center;
    width: 0.4375rem;
    height: 0.4375rem;
    border-radius: 50%;
    background: var(--el-border-color-darker);
  }

  .desk-change__text {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 0.8125rem;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  .desk-change__who {
    color: var(--el-text-color-regular);
    font-weight: 600;
  }

  .desk-change__system {
    margin: 0 var(--spacing-xxs);
    padding: 0 0.35rem;
    border: 1px solid var(--el-border-color);
    border-radius: 999px;
    font-size: 0.6875rem;
  }

  .desk-change__text .desk-comment__at {
    margin-left: var(--spacing-xs);
  }

  .desk-comments__composer {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
    padding-top: var(--spacing-sm-large);
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .desk-comments__picked {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .desk-comments__send {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .desk-comments__hint {
    margin-left: auto;
    color: var(--el-text-color-placeholder);
    font-size: 0.75rem;
  }
</style>
