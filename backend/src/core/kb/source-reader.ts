import type { KbSource, SourceChange } from './kb-shape'

// The ingestion seam (DESIGN-0014-C §Pipeline; streaming shape per spec
// 2026-06-10-kb-permissions-incremental-refresh §5/§7.1). The writer pulls one `Pull` per refresh:
// `unchanged` = the reader's cheap fingerprint matched, nothing to do; `full` = a complete listing
// streams in and the ingestor derives tombstones for the reader's sources by comparison against the
// index; `delta` = only changes stream in (explicit tombstones included) and the ingestor must NOT
// derive deletions. Streaming keeps ingest memory at O(1 document) regardless of corpus size.
// `commit()` advances the reader's fingerprints — the ingestor calls it only after the whole pull
// applied successfully, so a failed round is rescanned next time.
export interface Pull {
  mode: 'unchanged' | 'full' | 'delta'
  changes: AsyncIterable<SourceChange>
  commit(): void
  // A `full` listing that could not cover the whole source: a reader of several repositories that
  // could not read one of them this time (design 2026-10-08-kb-pk-from-gitlab, review fix W15). The
  // ingestor leaves every live document this answers `true` for out of the derived sweep and out of
  // the wipe guard's count: the listing says nothing about those documents, so their absence from
  // it is no evidence that they were deleted. Asked only after `changes` has been drained, because a
  // part can fail halfway through the stream. Absent means the listing covers the whole source.
  retains?(id: string): boolean
}

export interface SourceReader {
  // The sources this reader fully lists — the tombstone-derivation scope for full pulls.
  sources(): KbSource[]
  pull(): Promise<Pull>
  // The reader list is rebuilt when an integration setting it reads changes (`buildKbReaders`).
  // A new reader takes over the committed ingest state of the reader it replaces when that one
  // lists exactly the same documents (`sameListing`), so an unchanged source is not listed again in
  // full. Anything else starts from nothing. Absent on a reader that keeps no state.
  adoptState?(previous: SourceReader): void
}

// Whether two reader configs list the same documents: equal in everything except the credentials,
// which only decide how the source is read. Configs are plain JSON built by the same parser, so the
// serialised forms compare field by field.
export function sameListing<T extends object>(a: T, b: T, ...credentials: (keyof T)[]): boolean {
  const listing = (c: T) =>
    JSON.stringify({ ...c, ...Object.fromEntries(credentials.map((k) => [k, undefined])) })
  return listing(a) === listing(b)
}

export async function* iterate(changes: SourceChange[]): AsyncIterable<SourceChange> {
  yield* changes
}

// Canned multilingual corpus across GitLab wiki / Confluence / ERPNext — the working mock of
// the real index's content. Trilingual titles + DE/EN/ZH bodies exercise the cross-lingual search leg.
export class MockSourceReader implements SourceReader {
  sources(): KbSource[] {
    return ['gitlab', 'confluence', 'erpnext']
  }

  pull(): Promise<Pull> {
    return Promise.resolve({
      mode: 'full' as const,
      changes: iterate(this.corpus()),
      commit: () => {},
    })
  }

  private corpus(): SourceChange[] {
    return [
      {
        id: 'confluence:billing/sepa-mandate',
        source: 'confluence',
        url: 'https://confluence.team/billing/sepa-mandate',
        sourceLang: 'en',
        sourceLastModified: '2026-06-06T08:00:00Z',
        title: {
          de: 'SEPA-Mandat Export',
          en: 'SEPA mandate export',
          zh: 'SEPA 授权导出',
        },
        markdown: [
          '# SEPA mandate export',
          '',
          'Mandates are exported as part of the nightly billing run.',
          '',
          '## Nightly run',
          '',
          'The export job writes one file per mandate and uploads it to the bank gateway.',
          '',
          '## Troubleshooting',
          '',
          'A failed SEPA upload is retried with backoff; check the billing log for the mandate id.',
        ].join('\n'),
      },
      {
        id: 'confluence:finance/rechnung-lauf',
        source: 'confluence',
        url: 'https://confluence.team/finance/rechnung-lauf',
        sourceLang: 'de',
        sourceLastModified: '2026-06-05T12:30:00Z',
        title: {
          de: 'Rechnungslauf',
          en: 'Invoice run',
          zh: '发票批处理',
        },
        markdown: [
          '# Rechnungslauf',
          '',
          'Der Rechnungslauf erzeugt die monatlichen Rechnungen für alle Mandate.',
          '',
          '## Abrechnung',
          '',
          'Die Abrechnung bündelt offene Posten und schreibt sie in die SEPA-Lastschrift.',
        ].join('\n'),
      },
      {
        id: 'gitlab:billing-service/home',
        source: 'gitlab',
        url: 'https://gitlab.team/billing-service/-/wikis/home',
        sourceLang: 'en',
        sourceLastModified: '2026-06-07T15:45:00Z',
        title: {
          de: 'Billing-Service Wiki',
          en: 'Billing service wiki',
          zh: '结算服务 Wiki',
        },
        markdown: [
          '# Billing service',
          '',
          'The billing service owns invoice generation and the SEPA export pipeline.',
          '',
          '## Architecture',
          '',
          'A scheduled worker drives the nightly billing run and emits an audit event per invoice.',
        ].join('\n'),
      },
      {
        id: 'erpnext:relay/REL-1001',
        source: 'erpnext',
        url: 'https://erpnext.team/app/de-cn-collaboration/REL-1001',
        sourceLang: 'en',
        sourceLastModified: '2026-06-07T09:00:00Z',
        title: {
          de: 'REL-1001 Relay-Ticket',
          en: 'REL-1001 relay ticket',
          zh: 'REL-1001 中继工单',
        },
        markdown: [
          '# Add SEPA mandate export to the billing run',
          '',
          'Spec finalised; ready for CN implementation. Adds the mandate export step to the nightly run.',
        ].join('\n'),
      },
    ]
  }
}
