<!--
  AppPage —— 替代原 UiPage（页面容器）。
  保留原 API：loading 属性（v-loading 效果）+ header 具名 slot + 默认 slot。
-->
<script setup lang="ts">
  import { useSlots } from 'vue'

  defineOptions({ name: 'AppPage', inheritAttrs: true })
  withDefaults(defineProps<{ loading?: boolean }>(), { loading: false })

  const slots = useSlots()
</script>

<template>
  <div
    v-loading="loading"
    class="app-page"
    v-bind="$attrs"
  >
    <div
      v-if="slots.header"
      class="app-page__header"
    >
      <slot name="header" />
    </div>
    <div class="app-page__body">
      <slot />
    </div>
  </div>
</template>

<style scoped>
  .app-page {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
    /* UiPage's frame, lost in the Element Plus migration: every page title and its content
       sit together on one white surface instead of floating on the grey app background. */
    background: var(--color-background-base, #fff);
    margin: 20px;
    padding: 28px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-xl);
    box-shadow: var(--wb-shadow-card);
  }
  .app-page__body {
    flex: 1;
    min-height: 0;
  }
  @media (max-width: 30rem) {
    .app-page {
      margin: 0;
      padding: 16px;
      border: 0;
      border-radius: 0;
      box-shadow: none;
    }
  }
</style>
