// e2e stub upstream selfcheck (no DB, no network beyond 127.0.0.1). Run from backend/ with required env/DB:
//   npx ts-node --transpile-only src/runtime/mgw/e2e-stub-upstream.selfcheck.ts
// Proves: the scripted turn sequence per agent, the SSE parses through MGW's own StreamAssembler, the
// deliverable shell writes + commits in a real git repo, and panel answers parse with JDG's lane parser.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseChatSse } from '../../core/model-http/chat-stream'
import { parseLaneVerdict } from '../../visit/jdg/panel/lane-verdict'
import { lanePrompt } from '../../visit/jdg/panel/prompt'
import { DELIVERABLES, panelAnswer, script, startStub, writeAndCommit } from './e2e-stub-upstream'
import { StreamAssembler } from './model-port'

const tools = [{ type: 'function', function: { name: 'bash' } }]
const sys = (content: string) => ({ role: 'system', content })
const user = (content: string) => ({ role: 'user', content })
const called = (name: string) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id: 'c1', function: { name, arguments: '{}' } }],
})
const toolOut = (content: string) => ({ role: 'tool', tool_call_id: 'c1', content })

const tmpDirs: string[] = []

async function main(): Promise<void> {
  // 1. inner loop: coordinator → task(author, the prompt verbatim) → task(reviewer) → reviewer's answer
  const prompt = '# Station 0: turn the ticket into four artifacts\n\nbody'
  const c = [sys('You coordinate this work. You write nothing yourself.'), user(prompt)]
  const t1 = script({ messages: c, tools })
  assert.ok(
    'tool' in t1 &&
      t1.tool.name === 'task' &&
      t1.tool.args.subagent_type === 'author' &&
      t1.tool.args.prompt === prompt,
  )
  const t2 = script({ messages: [...c, called('task'), toolOut('done')], tools })
  assert.ok('tool' in t2 && t2.tool.args.subagent_type === 'reviewer')
  const t3 = script({
    messages: [...c, called('task'), toolOut('done'), called('task'), toolOut('PASS\nok')],
    tools,
  })
  assert.ok('text' in t3 && t3.text.startsWith('PASS'))
  const r = script({
    messages: [sys("You review an Agent's output. You can only read."), user('review')],
    tools,
  })
  assert.ok('text' in r && r.text.startsWith('PASS'))

  // 2. author: one bash call, then a final text; unknown heading and no-tools calls get text only
  const a1 = script({ messages: [sys('opencode'), user(prompt)], tools })
  assert.ok(
    'tool' in a1 &&
      a1.tool.name === 'bash' &&
      String(a1.tool.args.command).includes('AI-Contribution: ai-auto'),
  )
  const a2 = script({
    messages: [sys('opencode'), user(prompt), called('bash'), toolOut('written')],
    tools,
  })
  assert.ok('text' in a2)
  assert.ok('text' in script({ messages: [sys('You are a title generator'), user(prompt)] }))
  assert.ok('text' in script({ messages: [sys('opencode'), user('# Something else')], tools }))
  for (const h of [
    'Toolchain triage',
    'Toolchain author',
    'Station 1 — turn the accepted specs into a plan',
    'Station 2 — how a module Agent works',
  ]) {
    const t = script({ messages: [sys('x'), user(`# ${h}\n`)], tools })
    assert.ok('tool' in t && t.tool.name === 'bash', h)
  }

  // 3. SSE through MGW's assembler: tool call and text
  const asm = async (body: object): Promise<ReturnType<StreamAssembler['result']>> => {
    const srv = startStub(0)
    await new Promise((res) => srv.once('listening', res))
    const port = (srv.address() as { port: number }).port
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ ...body, stream: true }),
      })
      const a = new StreamAssembler('openai')
      for await (const ev of parseChatSse(res.body as unknown as AsyncIterable<Uint8Array>))
        a.event(ev.data as Record<string, unknown>)
      return a.result()
    } finally {
      srv.close()
    }
  }
  const s1 = await asm({ model: 'e2e-stub/author', messages: [sys('x'), user(prompt)], tools })
  assert.equal(s1.stop, 'tool_calls')
  assert.equal((s1.toolCalls[0] as { function: { name: string } }).function.name, 'bash')
  assert.ok(s1.usage.input > 0 && s1.usage.output > 0)
  const s2 = await asm({
    model: 'e2e-stub/reviewer',
    messages: [sys("You review an Agent's output."), user('r')],
  })
  assert.equal(s2.stop, 'stop')
  assert.ok(s2.text.startsWith('PASS'))

  // 4. the deliverable shell writes, journals and commits (S0 spec; S2 edits the sample repo and its tests pass)
  const repo = mkdtempSync(join(tmpdir(), 'e2e-stub-'))
  tmpDirs.push(repo)
  const sh = (cmd: string): string =>
    execFileSync('bash', ['-c', cmd], { cwd: repo, encoding: 'utf8' })
  sh(
    'git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init && mkdir -p .harness src test',
  )
  writeFileSync(join(repo, '.harness/ticket.md'), '# internal AIWB-7\n\nbody\n')
  writeFileSync(join(repo, '.git/info/exclude'), '.harness/\n')
  writeFileSync(
    join(repo, 'src/index.js'),
    "'use strict'\n\nclass TodoList {\n  constructor() {\n    this.items = []\n    this.nextId = 1\n  }\n\n  add(title) {\n    const item = { id: this.nextId++, title, done: false }\n    this.items.push(item)\n    return item\n  }\n\n  open() {\n    return this.items.filter((i) => !i.done)\n  }\n}\n\nmodule.exports = { TodoList }\n",
  )
  writeFileSync(
    join(repo, 'test/todo.test.js'),
    "'use strict'\n\nconst test = require('node:test')\nconst assert = require('node:assert/strict')\nconst { TodoList } = require('../src/index.js')\n",
  )
  sh('git add -A && git -c user.name=t -c user.email=t@t commit -q -m base')
  const byPrefix = (p: string) => DELIVERABLES.find(([k]) => k === p)![1]
  sh(writeAndCommit(byPrefix('Station 0')))
  assert.match(readFileSync(join(repo, 'spec/SPEC-TODO-1.md'), 'utf8'), /^Ticket: AIWB-7$/m)
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(repo, '.harness/journal.json'), 'utf8'))))
  assert.match(sh('git log -1 --format=%B'), /AI-Contribution: ai-auto/)
  assert.equal(sh('git ls-files .harness').trim(), '', '.harness is never committed')
  sh(writeAndCommit(byPrefix('Station 2')))
  assert.match(readFileSync(join(repo, 'src/index.js'), 'utf8'), /remove\(id\)/)
  sh('node --test test/todo.test.js')
  assert.match(sh('git log -1 --format=%B'), /^feat\(todo\): remove an item by id\n\nSELF-REVIEW /)

  // 5. panel: green parses as passed; red (configured) parses as one major Finding in the lane's criterion
  const lane = {
    id: 'fidelity',
    selection: 'core' as const,
    criteria: [{ id: 'fidelity', text: 'fidelity' }],
    reviewerAgent: 'agent:rev-spec-fidelity',
  }
  const p = lanePrompt(lane, [{ input: 'spec', content: '# SPEC-TODO-1\nVersion: 1' }] as never, [])
  const green = parseLaneVerdict(
    panelAnswer(p.system, p.user)!,
    lane,
    'spec-review',
    'a',
    new Set(),
  )
  assert.ok(green.ok && green.verdict.passed)
  const cfg = join(repo, 'cfg.json')
  writeFileSync(cfg, JSON.stringify({ red: ['lane:fidelity'] }))
  process.env.E2E_STUB_CONFIG = cfg
  const red = parseLaneVerdict(panelAnswer(p.system, p.user)!, lane, 'spec-review', 'a', new Set())
  assert.ok(red.ok && !red.verdict.passed && red.verdict.findings.length === 1, JSON.stringify(red))
  delete process.env.E2E_STUB_CONFIG
  assert.equal(panelAnswer('opencode', 'x'), null)

  console.log('e2e-stub-upstream selfcheck OK')
}

main()
  .finally(() => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
