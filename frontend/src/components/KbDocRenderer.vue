<script setup lang="ts">
  import { marked } from 'marked'
  import { computed, ref, watch } from 'vue'
  import { sanitizeMarkdownHtml } from '@/kb/markdownSanitize'
  import { splitBlocks, type RenderBlock } from '@/kb/renderer'
  import { createRequestSequence, settleToken } from '@/utils/asyncGuard'
  import { renderMermaid } from '@/utils/mermaid'

  // Renders a KB document body through the renderer registry (DESIGN-0003): markdown blocks via
  // `marked`, fenced ```mermaid blocks via mermaid (lazy-loaded so the heavy dependency never enters
  // the critical path or the unit tests). The split into blocks is pure (`splitBlocks`, unit-tested);
  // this component only turns each block into DOM. The body is NOT trusted: `KnowledgeView.vue` also
  // feeds it a KB doc's AI translation (`kb.translations[lang]?.body`), which is model output and
  // therefore prompt-influenceable (Task 1.6, security · critical). `marked` passes raw inline HTML
  // through unchanged, so its output is run through `sanitizeMarkdownHtml` (DOMPurify, `@/kb/
  // markdownSanitize`) before it ever reaches `v-html`.
  const props = defineProps<{ body: string }>()

  const blocks = computed<RenderBlock[]>(() => splitBlocks(props.body))

  function markdownHtml(content: string): string {
    const html = marked.parse(content, { async: false }) as string
    return sanitizeMarkdownHtml(html)
  }

  // Parsed and sanitised once per body, not on every render of the template.
  const rendered = computed(() =>
    blocks.value.map((b) => (b.type === 'markdown' ? { ...b, html: markdownHtml(b.content) } : b)),
  )

  // One reactive SVG per mermaid block, filled in asynchronously after mermaid loads.
  const diagrams = ref<Record<number, string>>({})
  // The body can change (a translation arriving, a different document) while a run is part way
  // through its blocks. The older run keeps writing into `diagrams` otherwise, dropping the previous
  // document's diagrams into the new one's slots.
  const renderSequence = createRequestSequence()

  watch(
    blocks,
    async (list) => {
      // Taken before the state is cleared, so the token names THIS run of the watcher.
      const token = renderSequence.begin()
      diagrams.value = {}
      const mermaidBlocks = list.map((b, i) => ({ b, i })).filter((x) => x.b.type === 'mermaid')
      if (mermaidBlocks.length === 0) {
        return
      }
      for (const { b, i } of mermaidBlocks) {
        const outcome = await settleToken(
          renderSequence,
          token,
          async () => {
            const { svg } = await renderMermaid('kb-mermaid', b.content)
            return svg
          },
          'diagram failed to render',
        )
        // A newer body is already rendering into `diagrams`; stop, rather than interleaving this
        // document's diagrams with the next one's.
        if (outcome.status === 'superseded') return
        // The placeholder says only that it failed; the console keeps the reason (syntax or mermaid).
        if (outcome.status === 'failed')
          console.warn('[kb] mermaid block failed to render', outcome.error)
        diagrams.value = {
          ...diagrams.value,
          [i]:
            outcome.status === 'ok'
              ? outcome.value
              : '<pre class="kb-mermaid-error">diagram failed to render</pre>',
        }
      }
    },
    { immediate: true },
  )
</script>

<template>
  <div class="kb-doc">
    <template
      v-for="(block, i) in rendered"
      :key="i"
    >
      <!--
        A block pair rather than disable-next-line: Prettier puts each attribute on its own line, so
        the `v-html` is never on the line after the marker. Both sources are sanitized: markdown
        through `sanitizeMarkdownHtml` (DOMPurify), diagrams by mermaid with securityLevel 'strict'.
      -->
      <!-- eslint-disable vue/no-v-html -->
      <div
        v-if="block.type === 'markdown'"
        class="kb-markdown"
        v-html="'html' in block ? block.html : ''"
      />
      <div
        v-else
        class="kb-mermaid"
        v-html="diagrams[i] ?? '<p class=&quot;kb-muted&quot;>rendering diagram…</p>'"
      />
      <!-- eslint-enable vue/no-v-html -->
    </template>
  </div>
</template>

<style scoped>
  .kb-doc {
    font-size: 0.92rem;
    line-height: 1.6;
    color: var(--el-text-color-primary, #1f2937);
  }

  .kb-markdown :deep(h1) {
    font-size: 1.3rem;
    margin: 0 0 0.6rem;
  }

  .kb-markdown :deep(h2) {
    font-size: 1.05rem;
    margin: 1rem 0 0.4rem;
  }

  .kb-markdown :deep(code) {
    background: var(--el-fill-color-light, #f3f4f6);
    padding: 0.05rem 0.3rem;
    border-radius: 4px;
    font-size: 0.85em;
  }

  .kb-mermaid {
    margin: 0.8rem 0;
    text-align: center;
  }

  /* The placeholders arrive through v-html, which carries no scoped attribute: reach them with :deep. */
  .kb-mermaid :deep(.kb-muted) {
    color: var(--el-text-color-secondary, #9ca3af);
    font-style: italic;
  }

  .kb-mermaid :deep(.kb-mermaid-error) {
    color: var(--el-color-danger, #dc2626);
    font-style: italic;
    white-space: pre-wrap;
  }
</style>
