import { onBeforeUnmount, reactive } from 'vue'

// The assistant panel is a floating, draggable, resizable, non-modal window (DESIGN-0003 §AI
// assistant). The geometry math — clamping the panel inside the viewport and to a minimum size — is
// pure and unit-tested here; the composable only wires pointer events to it. Keeping the math pure is
// why the panel can be verified without a DOM.

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Viewport {
  width: number
  height: number
}

const MIN_W = 280
const MIN_H = 200

// Keep the panel's top-left inside the viewport (so its header is always grabbable). Width/height are
// taken as-is here; resizing clamps size separately.
export function clampPosition(
  x: number,
  y: number,
  box: Box,
  vp: Viewport,
): { x: number; y: number } {
  const maxX = Math.max(0, vp.width - box.width)
  const maxY = Math.max(0, vp.height - box.height)
  return {
    x: Math.min(Math.max(0, x), maxX),
    y: Math.min(Math.max(0, y), maxY),
  }
}

// Clamp a proposed size to the minimum and to what fits from the panel's current origin.
export function clampSize(
  width: number,
  height: number,
  box: Box,
  vp: Viewport,
): {
  width: number
  height: number
} {
  return {
    width: Math.min(Math.max(MIN_W, width), Math.max(MIN_W, vp.width - box.x)),
    height: Math.min(Math.max(MIN_H, height), Math.max(MIN_H, vp.height - box.y)),
  }
}

function viewport(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight }
}

export function useDraggableResizable(initial: Box) {
  const box = reactive<Box>({ ...initial })

  let mode: 'move' | 'resize' | null = null
  let startX = 0
  let startY = 0
  let origin: Box = { ...initial }

  function onPointerMove(e: PointerEvent): void {
    if (!mode) {
      return
    }
    const dx = e.clientX - startX
    const dy = e.clientY - startY
    if (mode === 'move') {
      const next = clampPosition(origin.x + dx, origin.y + dy, box, viewport())
      box.x = next.x
      box.y = next.y
    } else {
      const next = clampSize(origin.width + dx, origin.height + dy, box, viewport())
      box.width = next.width
      box.height = next.height
    }
  }

  // A gesture ends on `pointerup`, but also when the browser takes the pointer away (`pointercancel`:
  // a touch scroll or system gesture) or the window loses focus mid-drag (`blur`: alt-tab). Without
  // those the panel keeps following the cursor with no button held.
  const END_EVENTS = ['pointerup', 'pointercancel', 'blur'] as const

  function stop(): void {
    mode = null
    window.removeEventListener('pointermove', onPointerMove)
    for (const ev of END_EVENTS) {
      window.removeEventListener(ev, stop)
    }
  }

  function begin(kind: 'move' | 'resize', e: PointerEvent): void {
    // No `preventDefault()` here: the panel root is `tabindex="-1"`, and a press on the header must
    // still focus it so Esc closes the panel. The bar's `user-select: none` already stops selection.
    mode = kind
    startX = e.clientX
    startY = e.clientY
    origin = { ...box }
    window.addEventListener('pointermove', onPointerMove)
    for (const ev of END_EVENTS) {
      window.addEventListener(ev, stop)
    }
  }

  onBeforeUnmount(stop)

  return {
    box,
    startDrag: (e: PointerEvent) => begin('move', e),
    startResize: (e: PointerEvent) => begin('resize', e),
  }
}
