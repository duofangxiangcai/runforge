<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { formatFileSize } from '@/relay/attachments'
  import type { Attachment } from '@/relay/contract'

  // Files on a ticket or a comment: an image is a tile that shows its thumbnail once the bytes have
  // arrived (and opens large on a click), everything else is a named file that downloads. An image
  // holds its tile from the start, so nothing moves when a thumbnail lands. Every file downloads by
  // name, the images included, through the button under the tile.
  const props = defineProps<{ files: Attachment[]; previews: Record<string, string> }>()
  const emit = defineEmits<{ download: [file: Attachment] }>()

  const { t } = useI18n()

  const images = computed(() => props.files.filter((f) => f.isImage))
  const plain = computed(() => props.files.filter((f) => !f.isImage))
</script>

<template>
  <div class="ticket-files">
    <ul
      v-if="images.length"
      class="ticket-files__thumbs"
    >
      <li
        v-for="f in images"
        :key="f.name"
        class="ticket-files__thumb"
        data-test="ticket-file-image"
      >
        <el-image
          v-if="previews[f.name]"
          :src="previews[f.name]"
          :alt="f.fileName"
          :width="96"
          :height="72"
          fit="cover"
          preview
        />
        <span
          v-else
          class="ticket-files__placeholder"
          aria-hidden="true"
        >
          <AppIcon name="image" />
        </span>
        <el-button
          link
          type="primary"
          class="ticket-files__caption"
          :title="t('pipelineTickets.files.download', { name: f.fileName })"
          @click="emit('download', f)"
        >
          <span class="ticket-files__name">{{ f.fileName }}</span>
        </el-button>
      </li>
    </ul>
    <ul
      v-if="plain.length"
      class="ticket-files__list"
    >
      <li
        v-for="f in plain"
        :key="f.name"
      >
        <el-button
          link
          type="primary"
          @click="emit('download', f)"
        >
          <AppIcon :name="f.isImage ? 'image' : 'paperclip'" />
          {{ f.fileName }}
          <span class="ticket-files__size">{{ formatFileSize(f.size) }}</span>
        </el-button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
  .ticket-files {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
  }

  .ticket-files__thumbs,
  .ticket-files__list {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs) var(--spacing-md);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .ticket-files__thumbs {
    gap: var(--spacing-sm);
  }

  .ticket-files__thumb {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xxs);
    width: 96px;
  }

  .ticket-files__thumb :deep(.el-image),
  .ticket-files__placeholder {
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-base);
  }

  .ticket-files__placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 96px;
    height: 72px;
    box-sizing: border-box;
    background: var(--el-fill-color-light);
    color: var(--el-text-color-placeholder);
    font-size: 1.25rem;
  }

  .ticket-files__caption {
    max-width: 100%;
    font-size: 0.75rem;
  }

  /* The button's own label box does not clip, so the name clips itself. */
  .ticket-files__name {
    display: block;
    max-width: 96px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ticket-files__size {
    margin-left: var(--spacing-xs);
    color: var(--el-text-color-secondary);
  }
</style>
