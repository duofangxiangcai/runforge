// The ERPNext (Helpdesk + Frappe core) doctype names the relay reads and writes.
export const HD_TICKET = 'HD Ticket'
export const HD_TICKET_STATUS = 'HD Ticket Status'
export const HD_TICKET_TYPE = 'HD Ticket Type'
export const HD_COMMENT = 'HD Ticket Comment'
export const HD_AGENT = 'HD Agent'
export const HD_ACTIVITY = 'HD Ticket Activity'
export const FRAPPE_FILE = 'File'
export const FRAPPE_TODO = 'ToDo'
// Knowledge Base doctypes (read by core/kb/erpnext-article-source-reader.ts).
export const HD_ARTICLE = 'HD Article'
export const HD_ARTICLE_CATEGORY = 'HD Article Category'

// Every doctype constant above, in declaration order. Keep in step when adding a constant.
export const ERPNEXT_DOCTYPES_USED: readonly string[] = [
  HD_TICKET,
  HD_TICKET_STATUS,
  HD_TICKET_TYPE,
  HD_COMMENT,
  HD_AGENT,
  HD_ACTIVITY,
  FRAPPE_FILE,
  FRAPPE_TODO,
  HD_ARTICLE,
  HD_ARTICLE_CATEGORY,
]

// The subset the backend creates, updates or assigns: createDoc/updateDoc (HD Ticket, HD Ticket
// Comment, HD Ticket Activity), upload_file (creates a File) and assignTo/unassignFrom (create and
// close ToDo rows).
export const ERPNEXT_DOCTYPES_WRITTEN: ReadonlySet<string> = new Set([
  HD_TICKET,
  HD_COMMENT,
  HD_ACTIVITY,
  FRAPPE_FILE,
  FRAPPE_TODO,
])
