<script setup lang="ts">
  import { onBeforeUnmount, onMounted, ref } from 'vue'
  import { FitAddon } from '@xterm/addon-fit'
  import { Terminal } from '@xterm/xterm'
  import '@xterm/xterm/css/xterm.css'
  import { useI18n } from '@/i18n/composable'
  import type { TerminalSession } from '@/terminal/contract'
  import { applyKey, PROMPT, renderOutput } from '@/terminal/lineEdit'

  // One xterm terminal bound to one live session (DESIGN-0022 §useSshSession). Local keystroke echo +
  // line editing are pure (`applyKey`); on Enter the line is submitted to the session and its output is
  // rendered. Stream sessions bridge raw PTY bytes → xterm and keystrokes → send (no local echo).
  // When the session closes (exit / idle), `closed` is emitted so the parent marks the tab.
  const props = defineProps<{ session: TerminalSession }>()
  const emit = defineEmits<{ closed: [] }>()
  const { t } = useI18n()

  const host = ref<HTMLElement | null>(null)
  let term: Terminal | null = null
  let fit: FitAddon | null = null
  let buffer = ''
  let observer: ResizeObserver | null = null

  // Once, however the end is noticed: a line session that closed on its own (it has no close
  // callback) is only discovered on the next keystroke, and every later keystroke would report it again.
  let closedReported = false
  function reportClosed() {
    if (closedReported) return
    closedReported = true
    emit('closed')
  }

  // xterm hands over whatever arrived together: a paste or grouped keystrokes as one string, a
  // special key as one escape sequence. `applyKey` reads one key at a time, so a string is fed to it
  // character by character (a pasted line ending in CR submits), and an escape sequence (arrows,
  // function keys) is dropped whole: the line editor has no cursor movement, and split up its tail
  // would be echoed as printable text.
  function handleData(data: string) {
    if (data.startsWith('\x1b')) return
    for (const key of data) handleKey(key)
  }

  function handleKey(key: string) {
    if (props.session.kind !== 'line') return
    if (props.session.closed) {
      reportClosed()
      return
    }
    if (!term) return
    const result = applyKey(buffer, key)
    buffer = result.buffer
    if (result.echo) term.write(result.echo)
    if (result.submit === undefined) return
    const output = props.session.write(result.submit)
    term.write(renderOutput(output))
    if (props.session.closed) {
      term.write(`\r\n${t('terminal.sessionClosed')}\r\n`)
      reportClosed()
    }
  }

  function onResize() {
    fit?.fit()
    if (term && props.session.kind === 'stream') {
      props.session.resize(term.cols, term.rows)
    }
  }

  onMounted(() => {
    if (!host.value) return
    term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: { background: '#0b1020' },
    })
    fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.value)
    fit.fit()

    if (props.session.kind === 'stream') {
      const session = props.session
      session.onData((chunk) => {
        if (!term) return
        term.write(chunk)
      })
      session.onClose(reportClosed)
      term.onData((d) => session.send(d))
      session.resize(term.cols, term.rows)
    } else {
      // line-oriented behavior: local echo + line editing
      term.writeln(props.session.banner)
      term.write(PROMPT)
      term.onData(handleData)
    }

    // The pane changes size without the window doing so (a tab shown again after v-show hid it, a
    // dialog finishing its opening animation), so the host element itself is watched. The window
    // listener is the fallback where ResizeObserver does not exist.
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(onResize)
      observer.observe(host.value)
    } else {
      window.addEventListener('resize', onResize)
    }
    term.focus()
  })

  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    window.removeEventListener('resize', onResize)
    term?.dispose()
    term = null
  })
</script>

<template>
  <div
    ref="host"
    class="terminal-pane"
  />
</template>

<style scoped>
  .terminal-pane {
    width: 100%;
    height: 100%;
    min-height: 320px;
    background: #0b1020;
    padding: 0.5rem;
    border-radius: 8px;
    overflow: hidden;
  }
</style>
