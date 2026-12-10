// Two letters for a person's avatar, the same wherever the person appears: an email's name parts
// (`alice.example@example.com` -> AE), a display name's first and last word (`A. Example` -> AE), the first two
// letters of a single word, and a question mark for nobody.
export function personInitials(person: string): string {
  const name = person.trim().split('@')[0]
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (words.length === 0) return '?'
  const first = [...words[0]]
  if (words.length === 1) return first.slice(0, 2).join('').toUpperCase()
  return (first[0] + [...words.at(-1)!][0]).toUpperCase()
}
