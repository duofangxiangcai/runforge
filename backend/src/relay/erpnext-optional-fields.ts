import { FrappeStatusError } from '../core/connectors/frappe'
import { errorMessage } from '../core/util/error-message'

// The HD Ticket custom fields an ERPNext instance may not have yet: `custom_project` and
// `custom_line` are added by a one-time admin step (design record 2026-11-04, §5.1,
// `docs/erpnext-helpdesk-config-for-relay.md`). A list read that names a column the instance lacks
// fails as a whole, which would cost every ticket, so such a read is repeated without the optional
// fields, and the absence is remembered for an hour before the instance is asked again. A document
// read (`getDoc`) needs none of this: it answers every field the instance has.
//
// Which failures count as "a field is missing" (`fieldShaped`): one that names an optional field,
// and Frappe's generic shapes that may not name it, because its error envelope does not always carry
// the field (the REST client reports `exception`, else `message`, else the bare status text,
// `http-frappe-rest-client.ts`): an unknown column (MariaDB 1054), "Field not permitted in query"
// (`DataError`), a `PermissionError` about a field, and a bare 417, the status Frappe answers its
// whole `ValidationError` family with. The shapes follow Frappe's own code and are NOT verified
// against cids-erpnext. A generic shape is only a suspicion: the absence is remembered only once the
// read without the optional fields succeeds, and when that read fails too its failure propagates.
// Any other failure (an outage, a refused credential, a rate limit) propagates unchanged, so it never
// reads as "no project".
export const HD_PROJECT_FIELDS = ['custom_project', 'custom_line'] as const

const RECHECK_MS = 60 * 60_000

const FIELD_ERROR = /field not permitted|unknown column|\(1054\b|invalid (?:field|column)/i

function fieldShaped(err: unknown, optional: readonly string[]): boolean {
  const message = errorMessage(err)
  if (optional.some((f) => message.includes(f))) return true
  if (FIELD_ERROR.test(message)) return true
  if (/PermissionError/.test(message) && /\b(?:field|column)\b/i.test(message)) return true
  return err instanceof FrappeStatusError && err.status === 417
}

export class OptionalHdFields {
  private absentSince: number | null = null

  constructor(
    private readonly optional: readonly string[] = HD_PROJECT_FIELDS,
    private readonly now: () => number = Date.now,
  ) {}

  async list<T>(required: readonly string[], read: (fields: string[]) => Promise<T>): Promise<T> {
    if (this.absentSince !== null && this.now() - this.absentSince < RECHECK_MS) {
      return read([...required])
    }
    try {
      const rows = await read([...required, ...this.optional])
      this.absentSince = null
      return rows
    } catch (err) {
      if (!fieldShaped(err, this.optional)) throw err
      const rows = await read([...required])
      this.absentSince = this.now()
      return rows
    }
  }
}
