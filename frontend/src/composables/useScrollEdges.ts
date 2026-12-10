import { getCurrentInstance, onUpdated, ref, watch, type Ref } from 'vue'

/**
 * Whether a scroll box has hidden content before / after its visible part on one axis. Feeds the
 * `wb-scroll-fade-x` / `wb-scroll-fade-y` edge fades in `styles/app.css` (`is-more-before`,
 * `is-more-after`), the scroll sign for boxes whose scrollbar is out of sight or hidden by the OS.
 *
 * Re-measured on scroll, when the box or one of its direct children changes size, and after every
 * re-render of the calling component (content that grows inside an already full box resizes
 * nothing). jsdom has no ResizeObserver; the guard keeps the composable usable in specs.
 */
export function useScrollEdges(target: Ref<HTMLElement | null>, axis: 'x' | 'y') {
  const before = ref(false)
  const after = ref(false)

  function measure() {
    const el = target.value
    if (!el) return
    const pos = axis === 'x' ? el.scrollLeft : el.scrollTop
    const max = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight
    // 1px slack: fractional layout sizes leave a sub-pixel "overflow" on a box that fits.
    before.value = pos > 1
    after.value = pos < max - 1
  }

  watch(
    target,
    (el, _old, onCleanup) => {
      if (!el) return
      measure()
      el.addEventListener('scroll', measure, { passive: true })
      let observer: ResizeObserver | undefined
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(measure)
        observer.observe(el)
        for (const child of el.children) observer.observe(child)
      }
      onCleanup(() => {
        el.removeEventListener('scroll', measure)
        observer?.disconnect()
      })
    },
    { immediate: true, flush: 'post' },
  )

  if (getCurrentInstance()) onUpdated(measure)

  return { before, after, measure }
}
