// Client-side half of the write-language rule: a ticket's prose is stored in English or German, never
// in Chinese. The server enforces the same thing (backend `write-language.ts`) and is the boundary —
// this exists so the author finds out while the text is still in the box, rather than after a save
// that comes back 400.
//
// "Does it contain Chinese", not "is it English or German", for the same reason as on the server:
// deciding the latter needs a model, and the former is exactly the rule the product states.
export const HAN = /[㐀-䶿一-鿿豈-﫿]/

const HAN_ALL = new RegExp(HAN.source, 'g')

export function hasChinese(text: string | undefined | null): boolean {
  return !!text && HAN.test(text)
}

// Only the mock provider needs this: it has no model, so its stand-in for a translation is the draft
// with the Chinese taken out — enough for the demo's own write guard to accept the result the way the
// real one accepts a real translation.
//
// Only the horizontal whitespace the removal leaves behind is collapsed: line breaks are the draft's
// paragraphs and survive. A Chinese run between two Latin words is removed without a space put in its
// place, so `Login<han>works` reads `Loginworks`; the mock is a stand-in, not a translator.
export function stripChinese(text: string): string {
  return text
    .replace(HAN_ALL, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
}
