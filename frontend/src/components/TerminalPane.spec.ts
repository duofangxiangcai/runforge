import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { LineSession, StreamSession } from '@/terminal/contract'

// xterm needs a real canvas; the pane's own logic is what is under test, so the terminal is a
// recorder that hands its data listener back to the test. Hoisted: vi.mock factories run first.
const { terminals, FakeTerminal, fit } = vi.hoisted(() => {
  const terminals: InstanceType<typeof FakeTerminal>[] = []
  class FakeTerminal {
    cols = 80
    rows = 24
    written: string[] = []
    dataListener: (data: string) => void = () => {}
    constructor() {
      terminals.push(this)
    }
    loadAddon() {}
    open() {}
    focus() {}
    dispose() {}
    write(text: string) {
      this.written.push(text)
    }
    writeln(text: string) {
      this.written.push(text)
    }
    onData(listener: (data: string) => void) {
      this.dataListener = listener
    }
  }
  return { terminals, FakeTerminal, fit: vi.fn() }
})
vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = fit
  },
}))

import TerminalPane from './TerminalPane.vue'

function lineSession(): LineSession & { lines: string[] } {
  const lines: string[] = []
  let closed = false
  return {
    kind: 'line',
    sessionId: 's1',
    banner: 'welcome',
    get closed() {
      return closed
    },
    lines,
    close() {
      closed = true
    },
    write(line: string) {
      lines.push(line)
      return ''
    },
  }
}

describe('TerminalPane', () => {
  beforeEach(() => {
    terminals.length = 0
    fit.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('submits a pasted line that ends in a carriage return', () => {
    const session = lineSession()
    mount(TerminalPane, { props: { session } })
    terminals[0].dataListener('ls -la\r')
    expect(session.lines).toEqual(['ls -la'])
  })

  it('drops an escape sequence whole instead of echoing its tail', () => {
    const session = lineSession()
    mount(TerminalPane, { props: { session } })
    terminals[0].dataListener('\x1b[A')
    terminals[0].dataListener('\r')
    expect(session.lines).toEqual([''])
    expect(terminals[0].written.join('')).not.toContain('[A')
  })

  it('reports a line session that closed on its own, once', () => {
    const session = lineSession()
    const w = mount(TerminalPane, { props: { session } })
    session.close()
    terminals[0].dataListener('a')
    terminals[0].dataListener('b')
    expect(w.emitted('closed')).toHaveLength(1)
  })

  it('refits when the pane itself changes size, not only the window', () => {
    let observed: () => void = () => {}
    const disconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observed = callback
        }
        observe() {}
        disconnect = disconnect
      },
    )
    const resize = vi.fn()
    const session = {
      kind: 'stream',
      sessionId: 's2',
      banner: '',
      closed: false,
      viewers: 0,
      close() {},
      send() {},
      onData() {},
      onClose() {},
      onViewers() {},
      resize,
    } as StreamSession
    const w = mount(TerminalPane, { props: { session } })
    fit.mockClear()
    resize.mockClear()
    observed()
    expect(fit).toHaveBeenCalledTimes(1)
    expect(resize).toHaveBeenCalledWith(80, 24)
    w.unmount()
    expect(disconnect).toHaveBeenCalled()
  })
})
