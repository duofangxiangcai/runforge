<script setup lang="ts">
  // Full-screen hand-over layer between an auth entry point and the app. Ui has no equivalent
  // (UiPage's `loading` is scoped to a page body), so this is hand-rolled — but every colour
  // comes from the ui-kit tokens so it reads as the same product.
  defineProps<{ message: string }>()
</script>

<template>
  <output
    class="app-loading"
    aria-live="polite"
  >
    <div class="app-loading__brand">Workbench</div>
    <div
      class="app-loading__spinner"
      aria-hidden="true"
    />
    <p class="app-loading__message">{{ message }}</p>
  </output>
</template>

<style scoped>
  .app-loading {
    position: fixed;
    inset: 0;
    z-index: 3000;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.25rem;
    background: var(--el-bg-color-page, #f5f7fb);
  }

  .app-loading__brand {
    font-size: 1.35rem;
    font-weight: 700;
    color: var(--el-color-primary, #2563eb);
  }

  .app-loading__spinner {
    width: 34px;
    height: 34px;
    border: 3px solid var(--el-border-color, #e4e7ed);
    border-top-color: var(--el-color-primary, #2563eb);
    border-radius: 50%;
    animation: app-loading-spin 0.8s linear infinite;
  }

  .app-loading__message {
    margin: 0;
    font-size: 0.9rem;
    color: var(--el-text-color-secondary, #909399);
  }

  @keyframes app-loading-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .app-loading__spinner {
      animation-duration: 2.4s;
    }
  }
</style>
