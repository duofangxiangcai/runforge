<!--
  WorkTable —— 表格薄封装，底层是 Element Plus 的 el-table。
  把 :columns 数组展开成 <el-table-column>，并把 column 的 template（或兼容别名 slot）
  字段转发为对应具名 slot；其余属性和事件全部透传给 el-table。

  业务文件用 <WorkTable :columns :data> + <template #xxx> 即可，无需重复写列展开。
-->
<script setup lang="ts">
  import { useAttrs, useSlots } from 'vue'
  import type { DefaultRow } from 'element-plus/es/components/table/src/table/defaults'

  export interface WorkColumn {
    prop?: string
    label?: string
    width?: string | number
    minWidth?: string | number
    fixed?: boolean | 'left' | 'right'
    sortable?: boolean | string
    align?: 'left' | 'center' | 'right'
    headerAlign?: 'left' | 'center' | 'right'
    showOverflowTooltip?: boolean
    className?: string
    labelClassName?: string
    formatter?: (row: unknown, column: unknown, value: unknown) => string
    /** 该列单元格使用的具名 slot（对应业务组件里的 <template #xxx>） */
    template?: string
    /** 该列表头使用的具名 slot */
    headerSlot?: string
    /** 兼容历史调用方传入的其他列字段 */
    [key: string]: unknown
  }

  defineOptions({ name: 'WorkTable', inheritAttrs: false })
  // 允许任意具名 slot（列名由 columns 的 template 字段决定，无法静态枚举）。
  // slot 的 row 类型为 any，因为具体行类型由各调用方的 data 决定，无法在此静态推断。
  defineSlots<Record<string, (props: any) => unknown>>()

  const props = withDefaults(
    defineProps<{
      columns?: WorkColumn[]
      data?: DefaultRow[]
      rowKey?: string
    }>(),
    { columns: () => [], data: () => [] },
  )

  const attrs = useAttrs()
  const slots = useSlots()

  /** 生成 el-table-column 的属性，剔除仅用于 slot 映射的字段 */
  function colAttrs(col: WorkColumn) {
    const {
      template: _t,
      headerSlot: _h,
      slot: _s,
      key: _k,
      ...rest
    } = col as WorkColumn & {
      slot?: string
      key?: string
    }
    return rest
  }

  /** 列的 key：优先 key/prop，其次 label */
  function colKey(col: WorkColumn, idx: number) {
    return String(col.prop ?? col.label ?? idx)
  }

  /** 单元格 slot 名：template 为主，slot 是旧调用方仍使用的别名。 */
  function cellSlot(col: WorkColumn): string | undefined {
    return col.template ?? (col as WorkColumn & { slot?: string }).slot
  }

  /** 该列是否有对应的 slot（业务文件里定义的 <template #xxx>） */
  function hasSlot(col: WorkColumn) {
    const name = cellSlot(col)
    return !!(name && slots[name])
  }
  function hasHeaderSlot(col: WorkColumn) {
    return !!(col.headerSlot && slots[col.headerSlot])
  }
</script>

<template>
  <el-table
    :data="props.data"
    :row-key="props.rowKey"
    v-bind="attrs"
  >
    <el-table-column
      v-for="(col, idx) in props.columns"
      :key="colKey(col, idx)"
      v-bind="colAttrs(col)"
    >
      <template
        v-if="hasHeaderSlot(col)"
        #header="scope"
      >
        <slot
          :name="col.headerSlot as string"
          v-bind="scope ?? {}"
        />
      </template>
      <template
        v-if="hasSlot(col)"
        #default="scope"
      >
        <slot
          :name="cellSlot(col) as string"
          v-bind="scope ?? {}"
        />
      </template>
    </el-table-column>
    <!-- 其他具名 slot 原样透传（如 #empty） -->
    <template
      v-for="(_, name) in slots"
      :key="name"
      #[name]="scope"
    >
      <slot
        v-if="!props.columns.some((c) => cellSlot(c) === name || c.headerSlot === name)"
        :name="name"
        v-bind="scope ?? {}"
      />
    </template>
  </el-table>
</template>
