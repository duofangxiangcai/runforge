<!--
  AppIcon —— 替代原 UiIcon（FontAwesome）。
  接收原来的 FontAwesome 图标名（如 lock、spinner、sync），映射到 Element Plus 图标组件。
  这样业务文件只需把 <AppIcon name="xxx"> 改成 <AppIcon name="xxx">，不必逐个改图标名。
-->
<script setup lang="ts">
  import { computed } from 'vue'
  import { iconComponentFor } from './iconMap'

  defineOptions({ name: 'AppIcon', inheritAttrs: false })

  const props = withDefaults(
    defineProps<{
      name: string
      size?: string | number
      color?: string
    }>(),
    { size: undefined, color: undefined },
  )

  const iconComponent = computed(() => iconComponentFor(props.name))

  const style = computed(() => ({
    ...(props.size
      ? { fontSize: typeof props.size === 'number' ? `${props.size}px` : props.size }
      : {}),
    ...(props.color ? { color: props.color } : {}),
  }))
</script>

<template>
  <el-icon
    :style="style"
    :class="$attrs.class"
  >
    <component :is="iconComponent" />
  </el-icon>
</template>
