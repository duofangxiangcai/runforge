import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import * as ElementPlusIconsVue from '@element-plus/icons-vue'

// 主题：Element Plus 默认样式 + styles/app.css（其中 theme.css 定义明暗主题的 CSS 变量）。

import App from './App.vue'
import { ICON_ALIASES } from './components/iconMap'
import router from './router'
import { installReporterWhileEnabled } from './logs/errorReporter'
import { installUnauthorizedHook } from './auth/unauthorizedHook'
import { messages, defaultLocale } from './i18n'
import { normalizeMessages } from './i18n/messages'
import { installLocalI18n } from './i18n/composable'
import './styles/app.css'

const app = createApp(App)

app.use(createPinia())
// After Pinia: a 401 from this app's API while signed in signs the user out (see the hook).
installUnauthorizedHook()
app.use(router)

// Element Plus：全局注册组件与图标。
app.use(ElementPlus)
for (const [name, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(name, component)
}
// A lot of legacy markup still passes FontAwesome-style names to `el-button icon="..."` and to our
// own `not-ready-icon` props. Element Plus resolves those strings as component names, so register
// the same aliases AppIcon uses; otherwise buttons render with an empty icon slot.
for (const [name, componentName] of Object.entries(ICON_ALIASES)) {
  app.component(name, ElementPlusIconsVue[componentName])
}

// vue-i18n：messages 已是 vue-i18n 兼容的嵌套结构。
const i18n = createI18n({
  legacy: false,
  locale: defaultLocale,
  fallbackLocale: defaultLocale,
  messages: normalizeMessages(messages) as never,
})
app.use(i18n)

// 让 setup 外的代码（工具函数）也能读取/切换 locale。
// legacy:false 下 i18n.global 是 Composer，locale 是 WritableComputedRef。
const globalComposer = i18n.global as unknown as { locale: { value: string } }
installLocalI18n(
  () => String(globalComposer.locale.value),
  (locale: string) => {
    globalComposer.locale.value = locale
  },
)

app.mount('#app')

// Browser error reports go to the backend log only while the backend log system is on. The status
// route needs a signed-in user, so this follows the session: installed after sign-in when enabled,
// removed again on sign-out.
installReporterWhileEnabled(app)
