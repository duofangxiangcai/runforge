import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { Attachment, RelayTicket } from '@/relay/contract'
import { useRelayStore } from '@/stores/relay'

// Thumbnails for the images on one ticket: its own files and the ones posted with a comment.
// Attachments are private in the tracker, so there is no URL an `<img>` could load; each image is
// fetched through the BFF with the reader's credential and shown from an object URL, which this owns
// and gives back when the ticket closes. The page mounts one ticket view per ticket, so the ticket id
// never changes under it; its files do, a beat after it opens (the detail read) and whenever a comment
// brings one.
export function useAttachmentPreviews(ticket: Ref<RelayTicket>): Ref<Record<string, string>> {
  const store = useRelayStore()
  const previews = ref<Record<string, string>>({})
  const asked = new Set<string>()
  let closed = false

  const images = (): Attachment[] =>
    [...ticket.value.attachments, ...ticket.value.comments.flatMap((c) => c.attachments)].filter(
      (a) => a.isImage,
    )

  async function fetchOne(a: Attachment): Promise<void> {
    try {
      const blob = await store.downloadAttachment(ticket.value.id, a.name)
      if (closed) return
      previews.value = { ...previews.value, [a.name]: URL.createObjectURL(blob) }
    } catch {
      // A thumbnail that will not load is not worth a message: the file still downloads by name.
    }
  }

  watch(
    () => images().map((a) => a.name),
    () => {
      for (const a of images()) {
        if (asked.has(a.name)) continue
        asked.add(a.name)
        void fetchOne(a)
      }
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    closed = true
    for (const url of Object.values(previews.value)) URL.revokeObjectURL(url)
  })

  return previews
}
