import { afterEach, beforeEach } from 'vitest'
import { config, enableAutoUnmount, VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import * as ElementPlusIconsVue from '@element-plus/icons-vue'
import { createI18n } from 'vue-i18n'
import { ICON_ALIASES } from '@/components/iconMap'
import { normalizeMessages } from '@/i18n/messages'
import { messages } from '@/i18n'

// Unmount every wrapper a test mounted, after that test.
//
// A component that schedules background work (debounced timers, polls) and stops it in
// `onBeforeUnmount` is only stopped if something unmounts it. A test that mounts and never unmounts
// leaves that work running into a LATER test, where it writes to shared stores and takes that test's
// page off screen: a failure in whichever test happens to be running, passing when run on its own.
//
// Global rather than per file, because the property belongs to every such component. The converse
// is worth knowing: a component that schedules work and has NO unmount hook still leaks, and this
// hook cannot fix that.
enableAutoUnmount(afterEach)

// VTU bug: unmount() 先 app.unmount() 再 removeEventHistory(vm)，
// 此时 vm.$ 已被销毁为 null，导致 TypeError。
// 在原型上打补丁：如果 $ 已为 null，跳过清理即可。
const _origUnmount = VueWrapper.prototype.unmount
VueWrapper.prototype.unmount = function (this: VueWrapper) {
  try {
    _origUnmount.call(this)
  } catch (e) {
    if (!(e instanceof TypeError && e.message.includes("reading '$'"))) throw e
  }
}

// The auth store keeps the session of the tab in sessionStorage (`stores/auth.ts`), and a fresh Pinia
// reads it back, which is the point in the app and a leak between tests: a spec that signs in once
// would start every later test of its file signed in. jsdom keeps both storages for the whole file.
// The tool specs (`tools/`) run in node, which has neither.
beforeEach(() => {
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear()
  if (typeof localStorage !== 'undefined') localStorage.clear()
})

// 全局注册真实 Element Plus 组件与图标，与 main.ts 一致。
// Element Plus 的 CSS 由 vitest 的 css 配置处理，不会在 jsdom 中解析失败。
config.global.plugins = [...(config.global.plugins ?? []), ElementPlus]
config.global.components = {
  ...config.global.components,
  ...ElementPlusIconsVue,
  ...Object.fromEntries(
    Object.entries(ICON_ALIASES).map(([name, component]) => [name, ElementPlusIconsVue[component]]),
  ),
}
// ElInputNumber 在 jsdom 里会因 input 元素引用问题崩溃（setAttribute on undefined），
// 全局 stub 为简单 input，避免拖垮整棵组件树。
config.global.stubs = {
  ...config.global.stubs,
  ElInputNumber: {
    props: ['modelValue', 'min', 'max', 'step', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<input type="number" :value="modelValue" :disabled="disabled" @input="$emit(\'update:modelValue\', Number($event.target.value))" />',
  },
}

// 全局注册 vue-i18n，让 useI18n 不报 "Need to install with app.use"。
// 用真实 messages（经 normalizeMessages 处理 ICU 格式），locale 锁定 en。
const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: normalizeMessages(messages) as never,
  missingWarn: false,
  fallbackWarn: false,
})
config.global.plugins = [...(config.global.plugins ?? []), i18n]
