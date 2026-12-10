import { DOC_TASKS, type DocTask } from './docs.types'
import type { DocsService } from './docs.service'
import type { CallContext, GatewayTool } from '../../gateway/tool'

// docs.* comes in through the same gateway front door, so like kb.* it passes the same governance
// envelope and is audited the same way.
//
// The three tools are deliberately kept separate from kb.* (design §4.1, option A): index routing
// does not produce rankings that can be fused, and the degradation semantics of the two paths
// differ (TEI failure vs repo cannot be fetched); once they are merged into a single return value,
// the harness can no longer tell "the spec does not say so" from "it cannot be read".
//
// These three names are at the same time the keys of the MCP-layer pk subset annotation and of the
// JSON Schema (gateway/mcp/mcp-tool-schemas.ts) — renaming them means changing that list as well,
// and docs-toolset.spec.ts has an alignment assertion guarding it.
export function docsToolset(docs: DocsService): GatewayTool[] {
  return [
    {
      name: 'docs.sources',
      axis: 'docs',
      kind: 'read',
      action: 'docs.sources',
      title: 'List the index-routed documentation sources and their index bodies',
      handler: async () => docs.sources(),
    },
    {
      name: 'docs.route',
      axis: 'docs',
      kind: 'read',
      action: 'docs.route',
      // The cap is part of the contract, which is why it is stated on the very line the model gets
      // to read: when `truncated` shows up in the result, this answer is **incomplete**, and the
      // caller should narrow task/repo/source and ask again instead of taking it for the whole set.
      title:
        'Route a task + repository to the documentation files that answer it (pointers only; ' +
        'capped — a `truncated` field in the result means there were more)',
      // The async is not decoration: the entry validation throws **synchronously**, and a handler
      // that throws synchronously bypasses every caller that only awaits the return value. async
      // turns a validation failure into a single rejection, shaped like a real fetch failure.
      handler: async (ctx: CallContext) =>
        docs.route({
          task: requireTask(ctx.input),
          repo: requireStr('docs.route', ctx.input, 'repo'),
          language: optionalStr('docs.route', ctx.input, 'language'),
          source: optionalStr('docs.route', ctx.input, 'source'),
        }),
    },
    {
      name: 'docs.read',
      axis: 'docs',
      kind: 'read',
      action: 'docs.read',
      title: 'Read one documentation file, with the source commit sha',
      handler: async (ctx: CallContext) =>
        docs.read(
          requireStr('docs.read', ctx.input, 'source'),
          requireStr('docs.read', ctx.input, 'path'),
        ),
    },
  ]
}

// The closed enum is validated right at the **entry point** (Q1): a task outside the enum is a
// caller error, not a "nothing found".
// Silently returning an empty set gets read by an unattended harness as "the spec does not say so"
// (§6.1).
function requireTask(input: CallContext['input']): DocTask {
  const value = input?.task
  if (typeof value !== 'string' || !(DOC_TASKS as readonly string[]).includes(value)) {
    throw new Error(`docs.route: task must be one of ${DOC_TASKS.join(' | ')}`)
  }
  return value as DocTask
}

function requireStr(tool: string, input: CallContext['input'], key: string): string {
  const value = input?.[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${tool}: ${key} is required`)
  }
  return value
}

// Absence is legal (these two parameters are optional to begin with), but "given yet unusable" is
// an error — silently dropping a malformed `source` makes the caller believe it has restricted
// itself to one source while everything is actually being fetched: a fetch that does not match the
// request and cannot be recognized as such.
function optionalStr(tool: string, input: CallContext['input'], key: string): string | undefined {
  const value = input?.[key]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${tool}: ${key} must be a non-empty string when given`)
  }
  return value
}
