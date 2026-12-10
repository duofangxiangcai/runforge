import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { ElCheckbox } from 'element-plus'

// The dependency scan dialog's row checkbox against the real Element Plus checkbox.
// Whether the repository name in the default slot labels the checkbox, and whether a tick
// reaches `update:modelValue`, is exercised here against the actual component.

function mountPick(disabled: boolean) {
  const ticks = ref<unknown[]>([])
  const Host = defineComponent({
    components: { ElCheckbox },
    setup() {
      return () =>
        h(
          ElCheckbox,
          {
            modelValue: false,
            disabled,
            'data-test': 'pick',
            'onUpdate:modelValue': (v: unknown) => ticks.value.push(v),
          },
          () => h('code', 'example/core'),
        )
    },
  })
  return { wrapper: mount(Host, { attachTo: document.body }), ticks }
}

describe('the scan row checkbox on Element Plus', () => {
  it('is labelled by the repository name and reports a tick', async () => {
    const { wrapper, ticks } = mountPick(false)
    const label = wrapper.get('label')
    expect(label.text()).toBe('example/core')
    await wrapper.get('input[type="checkbox"]').setValue(true)
    expect(ticks.value).toEqual([true])
    wrapper.unmount()
  })

  it('cannot be unticked when disabled', () => {
    const { wrapper } = mountPick(true)
    expect(wrapper.get('input[type="checkbox"]').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })
})
