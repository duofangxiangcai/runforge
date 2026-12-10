// Element Plus 的全局组件类型（el-* 标签在模板中的类型）。
// ui-kit 已移除，这里只保留 vue-i18n 的全局属性类型和全局图标。
/// <reference types="element-plus/global" />

import type { Composer, ComposerTranslation } from 'vue-i18n'

declare module 'vue' {
  interface GlobalComponents {
    // Element Plus 图标在 main.ts 中全局注册
    Search: (typeof import('@element-plus/icons-vue'))['Search']
    Plus: (typeof import('@element-plus/icons-vue'))['Plus']
  }
  interface ComponentCustomProperties {
    $t: ComposerTranslation
    $i18n: Composer
  }
}

export {}
