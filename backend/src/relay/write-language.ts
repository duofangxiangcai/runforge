import { BadRequestException } from '@nestjs/common'

// Prose that lands in ERPNext may only be English or German. Chinese is a reading language here: the
// panel renders it on demand and never stores it, so a ticket, an edit or a comment carrying Chinese
// is a client that skipped the translate step rather than a legitimate write.
//
// The check is "does this contain Chinese", not "is this English or German". Deciding the latter
// needs a language model — a call on every write, wrong often enough to block honest German — while
// the former is a character-class test that is exactly the rule the product states. Prose that is
// neither Chinese nor English nor German still gets through; that is not a case anyone in a DE↔CN
// workbench produces, and refusing it would cost a model call per write to catch nobody.
//
// Han characters only. Kana are not tested for: they would flag Japanese, which nothing here writes,
// and the ranges overlap nothing in the two languages actually allowed.
const HAN = /[㐀-䶿一-鿿豈-﫿]/

export function hasChinese(text: string | undefined | null): boolean {
  return !!text && HAN.test(text)
}

// Refuses the whole write, naming every offending field at once. One-at-a-time would send an author
// who pasted a Chinese title *and* description back twice for the same mistake.
//
// The caller passes the fields it is about to store, under the names its user would recognize — the
// message is read by somebody looking at a form, not at the wire format.
export function assertWritableProse(fields: Record<string, string | undefined>): void {
  const offending = Object.entries(fields)
    .filter(([, text]) => hasChinese(text))
    .map(([name]) => name)
  if (offending.length === 0) return
  throw new BadRequestException({
    message: 'Tickets are stored in English or German. Translate before saving.',
    fields: offending,
  })
}
