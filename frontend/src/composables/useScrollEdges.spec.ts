import { describe, expect, it } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useScrollEdges } from './useScrollEdges'

// jsdom lays nothing out, so the box's scroll geometry is pinned by hand.
function box(scrollWidth: number, clientWidth: number) {
  const el = document.createElement('div')
  Object.defineProperty(el, 'scrollWidth', { value: scrollWidth })
  Object.defineProperty(el, 'clientWidth', { value: clientWidth })
  return el
}

describe('useScrollEdges', () => {
  it('reports hidden content after the start, on both sides mid-way and before at the end', async () => {
    const target = ref<HTMLElement | null>(null)
    const scope = effectScope()
    const edges = scope.run(() => useScrollEdges(target, 'x'))!
    const el = box(1000, 400)
    target.value = el
    await nextTick()
    expect([edges.before.value, edges.after.value]).toEqual([false, true])

    el.scrollLeft = 300
    el.dispatchEvent(new Event('scroll'))
    expect([edges.before.value, edges.after.value]).toEqual([true, true])

    el.scrollLeft = 600
    el.dispatchEvent(new Event('scroll'))
    expect([edges.before.value, edges.after.value]).toEqual([true, false])

    scope.stop()
    el.scrollLeft = 0
    el.dispatchEvent(new Event('scroll'))
    expect(edges.before.value).toBe(true)
  })

  it('reports nothing for content that fits, sub-pixel overflow included', async () => {
    const target = ref<HTMLElement | null>(box(401, 400))
    const scope = effectScope()
    const edges = scope.run(() => useScrollEdges(target, 'x'))!
    await nextTick()
    expect([edges.before.value, edges.after.value]).toEqual([false, false])
    scope.stop()
  })
})
