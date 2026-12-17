<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import KbDegradedNotice from '@/components/KbDegradedNotice.vue'
  import { clampPosition, useDraggableResizable } from '@/kb/useDraggableResizable'
  import { useKbStore } from '@/stores/kb'
  import { useAuthStore } from '@/stores/auth'

  // The AI assistant (DESIGN-0003 §AI assistant): a floating, draggable, resizable, non-modal panel.
  // It runs a grounded RAG turn over the KnowledgeBase contract (search → cite only retrieved chunks)
  // and renders citation chips that open the cited document at its section. Geometry is the pure
  // `useDraggableResizable` math; the conversation + grounding live in the store.
  const emit = defineEmits<{ close: [] }>()
  const kb = useKbStore()
  const auth = useAuthStore()
  const { t } = useI18n()

  // Route B (design 2026-07-15 §8): a plugin-KB dropdown; selecting one reveals a CLI-mode toggle. Both
  // bind through store actions (which reset/mint the conversation thread) via get/set computed models,
  // so the same v-model wiring the deepSearch switch uses drives them.
  const root = ref<HTMLElement | null>(null)
  // Move focus into the panel on open so a keyboard user lands in the question box.
  onMounted(() => {
    void kb.loadPluginKbs()
    root.value?.querySelector('input')?.focus()
  })

  const kbOptions = computed(() => kb.pluginKbs.map((p) => ({ label: p.label, value: p.id })))

  const selectedKbModel = computed<string | undefined>({
    get: () => kb.selectedKb ?? undefined,
    set: (id) => kb.setSelectedKb(id || null),
  })

  const cliModeModel = computed({
    get: () => kb.cliMode,
    set: (value: boolean) => kb.setCliMode(value),
  })

  const deepSearchModel = computed({
    get: () => kb.deepSearch,
    set: (value: boolean) => kb.setDeepSearch(value),
  })

  const codeSearchModel = computed({
    get: () => kb.codeSearch,
    set: (value: boolean) => kb.setCodeSearch(value),
  })

  // CLI mode (route B) goes through the selected plugin-KB's own retrieval proxy, and that route has no code-search
  // channel -- the backend does not even read `codeSearch`. With both switches on, code search is silently discarded.
  //
  // The human ruling (2026-08-11) makes them mutually exclusive in the frontend only, and **disables rather than
  // hides**: a control that vanished is more confusing than one that is disabled ("where did that switch go?"), and
  // the tooltip explains why while disabled. The backend controller is untouched -- callers hitting the API directly still meet the silent discard, a cost that is known and accepted.
  const codeSearchLocked = computed(() => kb.cliMode)
  const codeSearchTip = computed(() =>
    codeSearchLocked.value ? t('knowledge.codeSearchCliModeHint') : t('knowledge.codeSearchHint'),
  )

  const { box, startDrag, startResize } = useDraggableResizable({
    x: Math.max(16, window.innerWidth - 420),
    y: 88,
    width: 380,
    height: 460,
  })

  // The composable clamps only while dragging. A window that shrinks afterwards would leave the
  // header, the only drag handle, off-screen; pull the panel back in on every resize.
  function reclamp(): void {
    const next = clampPosition(box.x, box.y, box, {
      width: window.innerWidth,
      height: window.innerHeight,
    })
    box.x = next.x
    box.y = next.y
  }
  onMounted(() => window.addEventListener('resize', reclamp))
  onBeforeUnmount(() => window.removeEventListener('resize', reclamp))

  const draft = ref('')

  // Enter confirms an IME candidate too: while composing, it must not send half-written text.
  function onEnter(event: Event | KeyboardEvent) {
    if (event instanceof KeyboardEvent && event.isComposing) {
      return
    }
    void send()
  }

  async function send() {
    const q = draft.value.trim()
    if (!q || kb.asking) {
      return
    }
    draft.value = ''
    await kb.ask(q)
  }
</script>

<template>
  <div
    ref="root"
    class="kb-assistant"
    role="dialog"
    :aria-label="t('knowledge.assistantTitle')"
    tabindex="-1"
    :style="{
      left: box.x + 'px',
      top: box.y + 'px',
      width: box.width + 'px',
      height: box.height + 'px',
    }"
    @keydown.esc="emit('close')"
  >
    <header
      class="kb-assistant__bar"
      @pointerdown="startDrag"
    >
      <AppIcon name="robot" />
      <span class="kb-assistant__title">{{ t('knowledge.assistantTitle') }}</span>
      <el-button
        size="small"
        icon="times"
        :aria-label="t('knowledge.assistantClose')"
        @click="emit('close')"
      />
    </header>

    <el-scrollbar class="kb-assistant__log">
      <p
        v-if="kb.assistant.length === 0"
        class="kb-assistant__hint"
      >
        {{ t('knowledge.assistantEmpty') }}
      </p>
      <div
        v-for="(turn, i) in kb.assistant"
        :key="i"
        class="kb-turn"
      >
        <div class="kb-turn__q">
          {{ turn.question }}
        </div>
        <!-- Above the answer, mirroring the backend's ordering: the caveat qualifies the text that
             follows, and a reader who has already skimmed the answer has stopped reading. -->
        <KbDegradedNotice
          v-if="turn.degraded"
          :reason="turn.degraded.reason"
        />
        <!-- A refusal is an error, not a caveat: there is no answer here at all, so an error alert is
             the honest loudness. The description is the backend's own sentence — it is what names the
             knowledge bases that WOULD have worked. -->
        <el-alert
          v-if="turn.refusal"
          class="kb-turn__refusal"
          type="error"
          :title="
            turn.refusal.kind === 'input'
              ? t('knowledge.askRefusedInput')
              : t('knowledge.askRefusedUnavailable')
          "
          :description="turn.refusal.detail"
          :closable="false"
          show-icon
        />
        <!-- The request never got through (network down / 500 / the stream died midway). Kept separate from refusal:
             that one is the backend deciding to refuse, this one is "the question never landed". The wording comes from
             i18n and detail is the underlying error text -- the only thing that distinguishes "the backend 500ed" from
             "you went offline". Placed above the answer: half an answer stays, but the reader must see it is unfinished first. -->
        <el-alert
          v-if="turn.failure"
          class="kb-turn__failure"
          type="error"
          :title="t('knowledge.askFailed')"
          :description="turn.failure.detail"
          :closable="false"
          show-icon
        />
        <div class="kb-turn__a">
          {{ turn.answer }}
        </div>
        <div
          v-if="turn.status"
          class="kb-turn__status"
        >
          <AppIcon
            name="spinner"
            spin
          />
          {{
            turn.status.type === 'searching'
              ? t('knowledge.statusSearching', { query: turn.status.query })
              : turn.status.type === 'code_searching'
                ? t('knowledge.codeSearching')
                : t('knowledge.statusReading')
          }}
        </div>
        <div
          v-if="turn.citations.length"
          class="kb-turn__cites"
        >
          <el-tag
            v-for="c in turn.citations"
            :key="`${c.documentId}#${c.anchor}`"
            class="kb-cite"
            @click="kb.openCitation(c.documentId)"
          >
            {{ c.label }}
          </el-tag>
        </div>
      </div>
    </el-scrollbar>

    <div
      v-if="kb.pluginKbs.length"
      class="kb-assistant__kbrow"
    >
      <el-select
        v-model="selectedKbModel"
        class="kb-assistant__kb-select"
        clearable
        size="small"
        :disabled="kb.asking"
        :placeholder="t('knowledge.pluginKbSelect')"
      >
        <el-option
          v-for="opt in kbOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <el-tooltip
        v-if="kb.selectedKb"
        :content="t('knowledge.cliModeHint')"
      >
        <span class="kb-assistant__cli">
          <span class="kb-assistant__cli-label">{{ t('knowledge.cliMode') }}</span>
          <el-switch
            v-model="cliModeModel"
            :disabled="kb.asking"
          />
        </span>
      </el-tooltip>
    </div>

    <footer class="kb-assistant__compose">
      <el-input
        v-model="draft"
        :placeholder="t('knowledge.assistantPlaceholder')"
        @keydown.enter="onEnter"
      />
      <el-tooltip :content="t('knowledge.deepSearchHint')">
        <el-switch
          v-model="deepSearchModel"
          :right-label="t('knowledge.deepSearch')"
        />
      </el-tooltip>
      <!-- Admin-only (defence in depth — the real gate is the backend's 403 in KbController.ask, not
           this v-if). Hiding the control from a non-admin is not itself a permission check.
           With a visible label, matching the CLI switch above: two bare switches side by side cannot be told apart without hovering. -->
      <el-tooltip
        v-if="auth.isAdmin"
        :content="codeSearchTip"
      >
        <span class="kb-assistant__code">
          <span class="kb-assistant__code-label">{{ t('knowledge.codeSearch') }}</span>
          <el-switch
            v-model="codeSearchModel"
            :disabled="codeSearchLocked"
            data-test="code-search-switch"
          />
        </span>
      </el-tooltip>
      <el-button
        type="primary"
        size="small"
        icon="paper-plane"
        :aria-label="t('knowledge.assistantSend')"
        :disabled="kb.asking"
        :loading="kb.asking"
        @click="send"
      />
    </footer>

    <span
      class="kb-assistant__resize"
      @pointerdown="startResize"
    />
  </div>
</template>

<style scoped>
  .kb-assistant {
    position: fixed;
    z-index: 1000;
    display: flex;
    flex-direction: column;
    background: var(--el-bg-color-overlay);
    border: 1px solid var(--el-border-color-lighter, #e5e7eb);
    border-radius: var(--radius-lg, 22px);
    box-shadow: var(--wb-shadow-raised, var(--el-box-shadow));
    overflow: hidden;
  }

  .kb-assistant__bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    background: var(--el-color-primary, #2563eb);
    color: var(--el-color-white);
    cursor: move;
    user-select: none;
  }

  .kb-assistant__title {
    font-weight: 600;
    font-size: 0.9rem;
    flex: 1;
  }

  .kb-assistant__log {
    flex: 1;
    min-height: 0;
    padding: 0.75rem;
  }

  .kb-assistant__hint {
    color: var(--el-text-color-secondary, #9ca3af);
    font-size: 0.85rem;
  }

  .kb-turn {
    margin-bottom: 0.9rem;
  }

  .kb-turn__q {
    font-weight: 600;
    font-size: 0.88rem;
    margin-bottom: 0.3rem;
  }

  .kb-turn__refusal,
  .kb-turn__failure {
    margin: 0.4rem 0 0.6rem;
  }

  .kb-turn__a {
    white-space: pre-wrap;
    font-size: 0.86rem;
    line-height: 1.5;
    color: var(--el-text-color-regular, #374151);
  }

  .kb-turn__status {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    margin-top: 0.35rem;
    font-size: 0.8rem;
    font-style: italic;
    color: var(--el-text-color-secondary, #9ca3af);
  }

  .kb-turn__cites {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-top: 0.5rem;
  }

  .kb-cite {
    cursor: pointer;
  }

  .kb-assistant__kbrow {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.4rem 0.75rem 0;
  }

  .kb-assistant__kb-select {
    flex: 1;
    min-width: 0;
  }

  .kb-assistant__cli {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    color: var(--el-text-color-secondary, #6b7280);
    white-space: nowrap;
  }

  .kb-assistant__code {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    color: var(--el-text-color-secondary, #6b7280);
    white-space: nowrap;
  }

  .kb-assistant__compose {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem 0.6rem;
    padding: 0.6rem 0.75rem;
    border-top: 1px solid var(--el-border-color-lighter, #f0f0f0);
  }

  /* The question takes a row of its own, so the switches beside it cannot squeeze it to a stub. */
  .kb-assistant__compose > .el-input {
    flex: 1 1 100%;
  }

  .kb-assistant__compose > .el-button {
    margin-left: auto;
  }

  .kb-assistant__resize {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 16px;
    height: 16px;
    cursor: nwse-resize;
    background: linear-gradient(135deg, transparent 50%, var(--el-border-color, #cbd5e1) 50%);
  }
</style>
