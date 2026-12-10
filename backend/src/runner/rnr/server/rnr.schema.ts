import { registerSchema } from '../../../engine/shell/schema-registry'

// The Attempt's two scoped tokens (D-13.1; MGW.md L3 `scoped_token` columns that the :3002 guard needs).
// Only the sha256 of a token is stored. Deleted 7 days after exp (AttemptTokens.grant purges).
export const RNR_SCHEMA = registerSchema({
  name: 'rnr',
  statements: [
    `create table if not exists rnr_attempt_token (
       token_hash    text primary key,
       kind          text not null check (kind in ('runner','model')),
       scopes        text[] not null,
       attempt_id    text not null,
       run_id        text not null,
       ticket_ref    text,
       issued_at     timestamptz not null default now(),
       exp           timestamptz not null,
       revoked_at    timestamptz,
       revoke_reason text,
       check (exp < issued_at + interval '1 day')
     )`,
    `create index if not exists rnr_attempt_token_attempt on rnr_attempt_token (attempt_id) where revoked_at is null`,
    `create index if not exists rnr_attempt_token_run on rnr_attempt_token (run_id) where revoked_at is null`,
  ],
})
