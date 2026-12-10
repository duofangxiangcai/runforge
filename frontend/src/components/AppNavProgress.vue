<script setup lang="ts">
  import { onUnmounted, ref, watch } from 'vue'

  // Indeterminate top bar for in-app route changes. It never covers the chrome — the user keeps
  // looking at the page they came from until the next one is ready.
  // `belowBar`: the app bar is painted in --el-color-primary, so a primary-coloured bar laid over it
  // is invisible. When the bar is on screen, sit on its bottom edge instead — against the page
  // background, where it actually reads.
  const props = withDefaults(defineProps<{ active: boolean; belowBar?: boolean }>(), {
    belowBar: false,
  })

  // A route chunk that is already cached resolves in a few milliseconds; painting the bar for those
  // reads as a flicker. Only show it once a navigation has been slow enough to be worth reporting.
  const DELAY_MS = 150

  const visible = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  watch(
    () => props.active,
    (active) => {
      clearTimer()
      if (active) {
        timer = setTimeout(() => {
          visible.value = true
        }, DELAY_MS)
      } else {
        visible.value = false
      }
    },
    // Immediate, so mounting while a navigation is already in flight still arms the bar.
    { immediate: true },
  )

  onUnmounted(clearTimer)
</script>

<template>
  <div
    v-if="visible"
    class="nav-progress"
    :class="{ 'nav-progress--below-bar': belowBar }"
  >
    <div class="nav-progress__bar" />
  </div>
</template>

<style scoped>
  .nav-progress {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 2000;
    height: 2px;
    overflow: hidden;
    background: transparent;
  }

  /* --app-bar-height is declared on .app-shell in App.vue and inherits down to here. */
  .nav-progress--below-bar {
    top: var(--app-bar-height, 0px);
  }

  .nav-progress__bar {
    width: 40%;
    height: 100%;
    background: var(--el-color-primary, #2563eb);
    animation: nav-progress-slide 1.1s ease-in-out infinite;
  }

  @keyframes nav-progress-slide {
    from {
      transform: translateX(-100%);
    }

    to {
      transform: translateX(350%);
    }
  }
</style>
