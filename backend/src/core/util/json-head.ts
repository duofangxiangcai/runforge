/**
 * The value the first part of a JSON text stands for, when the rest was never read: every member
 * and element the head holds whole, a string value it cuts into kept up to the cut, everything
 * after dropped. Null when the head holds no value at all.
 *
 * For a reader that asks the database for the head of a large document it will only show cut
 * (`AttemptRepo.listEventsForAttempts`), so that the head is still a value the usual redaction walks
 * string by string rather than JSON text, where an escaped quote would hide a credential from it.
 */
export function parseJsonHead(head: string): unknown {
  const scan = scanHead(head)
  const candidates: string[] = []
  if (scan.inString) {
    // An escape the cut splits (`\`, `\u00`) is dropped, not read as something else.
    const { escapeAt } = scan
    const split = escapeAt >= 0 && escapeAt + (head[escapeAt + 1] === 'u' ? 6 : 2) > head.length
    candidates.push(`${split ? head.slice(0, escapeAt) : head}"${closersOf(scan.open)}`)
  }
  candidates.push(head)
  if (scan.safe > 0) candidates.push(head.slice(0, scan.safe) + scan.safeClosers)
  for (const text of candidates) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      // The next, shorter reading.
    }
  }
  return null
}

// The closers of the containers open at the end of a head, and the last point at which the head,
// closed by the closers open there, is complete JSON: right after an opening or a closing bracket,
// and right before a comma.
interface HeadScan {
  readonly open: string[]
  safe: number
  safeClosers: string
  inString: boolean
  escapeAt: number
}

const closersOf = (open: readonly string[]): string => [...open].reverse().join('')

function scanHead(head: string): HeadScan {
  const scan: HeadScan = { open: [], safe: 0, safeClosers: '', inString: false, escapeAt: -1 }
  for (let i = 0; i < head.length; i++) {
    const c = head[i]
    if (!scan.inString) {
      scanStructural(c, i, scan)
    } else if (c === '\\') {
      scan.escapeAt = i
      i += head[i + 1] === 'u' ? 5 : 1
    } else if (c === '"') {
      scan.inString = false
    }
  }
  return scan
}

// One character outside a string: a quote opens one, a bracket opens or closes a container, and a
// bracket or a comma marks a safe point.
function scanStructural(c: string, i: number, scan: HeadScan): void {
  if (c === '"') {
    scan.inString = true
    return
  }
  if (c === '{' || c === '[') {
    scan.open.push(c === '{' ? '}' : ']')
    scan.safe = i + 1
  } else if (c === '}' || c === ']') {
    scan.open.pop()
    scan.safe = i + 1
  } else if (c === ',') {
    scan.safe = i
  } else {
    return
  }
  scan.safeClosers = closersOf(scan.open)
}
