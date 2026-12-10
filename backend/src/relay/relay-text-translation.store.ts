import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { runIdempotentDdl } from '../core/db/ddl'

// Postgres cache of one piece of ticket prose -> its rendering in one language. A sibling of
// `relay_title_translation` rather than a widening of it: a title is translated into all three
// languages at once and read back as a trilingual object, while an explanation or a comment is
// translated into whichever language somebody asked for and never into the other two. Keeping them
// apart means neither table has columns the other's rows leave empty.
//
// Keyed by (sha256 of the source text, target language), which makes the cache content-addressed:
// two tickets that happen to say the same thing share the entry, and a comment — which is never
// edited after it is posted — is translated once and then read for free forever.
//
// Local only. Nothing here is ever written back to ERPNext.
export interface TextTranslationKey {
  hash: string
  lang: string
}

@Injectable()
export class RelayTextTranslationStore implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // The payload column is `text`, which reads oddly next to `text_hash` — it holds the translation,
  // not the source. The name is not ours to pick: this table already exists on the shared database
  // with rows in it, written by an earlier pass at this feature, and the column is what it is. Code
  // bends to the table rather than the table to the code, because the table has data and the DDL
  // below would not have moved it anyway: `if not exists` matches on the name alone, so a table of
  // the same name with different columns is accepted silently and only fails at the first query.
  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists relay_text_translation (
         text_hash text not null,
         lang text not null,
         text text not null,
         model text,
         created_at timestamptz not null default now(),
         primary key (text_hash, lang)
       )`,
    )
  }

  // One round trip for however many pieces the caller holds: a ticket with a dozen comments would
  // otherwise open with a dozen queries, and the whole point of the cache is that reading a
  // translated ticket costs nothing once it has been read.
  //
  // Keyed by (hash, lang) rather than by hash alone, which is what lets two people read the same
  // ticket in different languages: a German reader's rows and a Chinese reader's rows sit side by
  // side and never overwrite each other, while two German readers share the one entry.
  async getMany(keys: TextTranslationKey[]): Promise<Map<string, string>> {
    const found = new Map<string, string>()
    if (keys.length === 0) return found
    //
    // Two array parameters rather than two placeholders per key: Postgres caps a statement at 65535
    // bind parameters, and a per-key list would fail the whole read for a large enough ticket.
    const { rows } = await this.pool.query<{ text_hash: string; lang: string; text: string }>(
      `select text_hash, lang, text
         from relay_text_translation
        where (text_hash, lang) in (select * from unnest($1::text[], $2::text[]))`,
      [keys.map((k) => k.hash), keys.map((k) => k.lang)],
    )
    for (const row of rows) found.set(`${row.text_hash}:${row.lang}`, row.text)
    return found
  }

  async put(key: TextTranslationKey, translated: string, model: string): Promise<void> {
    await this.pool.query(
      `insert into relay_text_translation (text_hash, lang, text, model)
       values ($1, $2, $3, $4)
       on conflict (text_hash, lang) do update
         set text = excluded.text, model = excluded.model`,
      [key.hash, key.lang, translated, model],
    )
  }
}
