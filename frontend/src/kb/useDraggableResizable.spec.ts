import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent } from 'vue'
import { clampPosition, clampSize, useDraggableResizable, type Box } from './useDraggableResizable'

const box: Box = { x: 100, y: 100, width: 320, height: 400 }
const vp = { width: 1000, height: 800 }

describe('draggable/resizable geometry (pure clamp math)', () => {
  it('keeps the panel inside the viewport', () => {
    expect(clampPosition(-50, -50, box, vp)).toEqual({ x: 0, y: 0 })
    expect(clampPosition(5000, 5000, box, vp)).toEqual({
      x: vp.width - box.width,
      y: vp.height - box.height,
    })
    expect(clampPosition(200, 150, box, vp)).toEqual({ x: 200, y: 150 })
  })

  it('clamps size to the minimum', () => {
    const small = clampSize(10, 10, box, vp)
    expect(small.width).toBe(280)
    expect(small.height).toBe(200)
  })

  it('clamps size to what fits from the panel origin', () => {
    const big = clampSize(5000, 5000, box, vp)
    expect(big.width).toBe(vp.width - box.x)
    expect(big.height).toBe(vp.height - box.y)
  })
})

describe('useDraggableResizable gesture end', () => {
  function harness() {
    let api!: ReturnType<typeof useDraggableResizable>
    const wrapper = mount(
      defineComponent({
        setup() {
          api = useDraggableResizable({ x: 10, y: 10, width: 300, height: 300 })
          return () => null
        },
      }),
    )
    return { api, wrapper }
  }

  // jsdom has no PointerEvent constructor; the composable reads only clientX/clientY.
  const pointer = (type: string, x: number, y: number) =>
    new MouseEvent(type, { clientX: x, clientY: y })

  for (const end of ['pointerup', 'pointercancel', 'blur']) {
    it(`stops following the pointer after ${end}`, () => {
      const { api, wrapper } = harness()
      api.startDrag({ clientX: 0, clientY: 0 } as PointerEvent)
      window.dispatchEvent(pointer('pointermove', 20, 20))
      expect(api.box.x).toBe(30)
      window.dispatchEvent(end === 'blur' ? new Event('blur') : pointer(end, 20, 20))
      window.dispatchEvent(pointer('pointermove', 60, 60))
      expect(api.box.x).toBe(30)
      wrapper.unmount()
    })
  }
})
