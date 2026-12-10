// The Helpdesk activity sentence for an assignment change: the additions and then the withdrawals,
// the two joined by " & " when a change did both. Empty when nothing moved, which is the caller's
// signal that there is no row to write. Shared by every ticket source so the feed reads alike.
export function assignmentAction(added: string[], dropped: string[]): string {
  const parts: string[] = []
  if (added.length > 0) parts.push(`assigned ${added.join(', ')}`)
  if (dropped.length > 0) parts.push(`unassigned ${dropped.join(', ')}`)
  return parts.join(' & ')
}
