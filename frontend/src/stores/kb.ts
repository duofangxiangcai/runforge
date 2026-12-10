import { defineStore } from 'pinia'
import { demoToken } from '@/agent/runStatus'
import { KbAskError, streamAsk, type AskEvent, type AskHistoryTurn } from '@/kb/askStream'
import { composeAnswer, type AssistantCitation } from '@/kb/assistant'
import type { KbDocument, KnowledgeBase, Lang, SearchResult, TreeNode } from '@/kb/contract'
import { worseReason, type DegradedReasonLike } from '@/kb/degraded'
import { columnsFor } from '@/kb/langMode'
import { createKnowledgeBase, type ProviderMode } from '@/kb/provider'
import { fetchPluginKbs, type PluginKbInfo } from '@/kb/pluginKbs'
import { fetchRefreshStatus, triggerRefresh, type KbRefreshStatus } from '@/kb/refresh'
import { fetchTranslation, TranslationUnavailable } from '@/kb/translation'
import { useAuthStore } from '@/stores/auth'
import { defaultProviderMode } from '@/providerMode'

// The KB store (DESIGN-0003 §State/UX) — a thin `kbStore` over the `KnowledgeBase` contract. It holds
// the browse tree, the open document, the language mode, search results, and the assistant
// conversation; it never knows whether it talks to the mock or the real provider (the seam). The
// provider is built lazily from the current session token so the real path authenticates as the
// signed-in user; the demo defaults to the offline mock provider.

// One assistant turn. The answer is grounded — its citations are always a subset of the chunks the
// search returned (the grounding guarantee, asserted in the assistant logic + its tests).
export interface AssistantTurn {
  question: string
  answer: string
  citations: AssistantCitation[]
  // Transient agentic-escalation progress (design 2026-07-14 §6) — set while a searching/reading SSE
  // event is the most recent one seen for this turn, cleared the moment a token or the turn ends.
  status?:
    | { type: 'searching'; query: string }
    | { type: 'reading'; documentId: string }
    | { type: 'code_searching' }
  // The retrieval this answer stands on was not trustworthy (design 2026-08-04 §6.1). Unlike `status`
  // this is NOT transient: it arrives before the first token and qualifies the whole answer, so a
  // token arriving afterwards does not withdraw it. Several may arrive for one turn (the agentic
  // escape hatch re-retrieves) — they do not cancel out, we keep the most severe.
  degraded?: { reason: DegradedReasonLike }
  // The backend refused this turn before it opened the stream (c0ddbee) — no answer exists, and
  // "the assistant is unavailable right now" would be a lie about a 400: the assistant is fine, the
  // request named a knowledge base that is not there. `kind` picks the headline because the next step
  // differs (pick another KB vs. tell whoever runs the deployment); `detail` is the backend's own
  // sentence, which is the only thing that says WHICH ids would have worked.
  refusal?: { kind: RefusalKind; detail: string }
  // This turn **failed**: not the backend deciding to refuse before opening the stream (that is `refusal`), but the
  // request never getting through -- network down, a 500, the stream dying midway. This used to be a hard-coded
  // English `answer`, with two consequences: German and Chinese readers could not read it, and a failure looked
  // exactly like "the assistant answered" (the same shape e0ed6f1 fixed on the search side). The store records only
  // facts and the wording belongs to i18n -- consistent with `refusal`. Characters already in `answer` are not
  // cleared: they really did arrive; but half an answer must carry this mark, or it looks like a finished reply.
  failure?: { detail: string }
}

export type RefusalKind = 'input' | 'unavailable'

// Only the two statuses the backend actually distinguishes get a wording of their own. Anything else
// keeps the generic fallback rather than guessing which of the two it is — a confident wrong headline
// is worse than a vague right one.
function refusalKindFor(status: number): RefusalKind | null {
  if (status === 400) {
    return 'input'
  }
  if (status === 503) {
    return 'unavailable'
  }
  return null
}

let kb: KnowledgeBase | null = null
let kbMode: ProviderMode = defaultProviderMode
let pollTimer: number | null = null
// Bumped whenever the poll is stopped from outside, so a tick already awaiting its status read does
// not schedule another one after the stop.
let pollGeneration = 0

function stopRefreshPoll(): void {
  if (pollTimer !== null) window.clearTimeout(pollTimer)
  pollTimer = null
  pollGeneration += 1
}
// The refresh-status poll: base interval, the cap its backoff grows to, and how many failed reads
// in a row end it (see `watchRefresh`).
const REFRESH_POLL_MS = 3000
const REFRESH_POLL_MAX_MS = 30_000
const REFRESH_POLL_MAX_FAILURES = 5

function provider(): KnowledgeBase {
  kb ??= createKnowledgeBase(kbMode, () => demoToken(useAuthStore().currentUser?.username))
  return kb
}

const sessionToken = (): string | null => demoToken(useAuthStore().currentUser?.username)

// A per-conversation thread id (mapped server-side to a native `claude --resume` session). It is NOT a
// security token, only a uniqueness key, so it must never throw: `crypto.randomUUID()` exists only in a
// secure context (HTTPS/localhost), so a LAN-IP + plain-HTTP dev origin would throw "randomUUID is not a
// function". Prefer it, fall back to `getRandomValues` (available in insecure contexts), then to a plain
// time+random id (always available).
function newThreadId(): string {
  const c: Crypto | undefined = globalThis.crypto
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID()
  }
  if (typeof c?.getRandomValues === 'function') {
    const b = c.getRandomValues(new Uint8Array(16))
    b[6] = (b[6] & 0x0f) | 0x40
    b[8] = (b[8] & 0x3f) | 0x80
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'))
    return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`
  }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// Applies one streamed event to the turn it belongs to (the store passes its reactive array element).
function applyAskEvent(turn: AssistantTurn, ev: AskEvent): void {
  if (ev.type === 'token') {
    turn.answer += ev.text
    turn.status = undefined
  } else if (ev.type === 'citations') {
    turn.citations = ev.citations
  } else if (ev.type === 'searching') {
    turn.status = { type: 'searching', query: ev.query }
  } else if (ev.type === 'reading') {
    turn.status = { type: 'reading', documentId: ev.documentId }
  } else if (ev.type === 'code_search_started') {
    // A transient status like searching/reading: cleared when the first token arrives.
    turn.status = { type: 'code_searching' }
  } else if (ev.type === 'degraded') {
    // Never overwritten by a later, milder one and never cleared: any occurrence means
    // the whole answer is untrustworthy (the backend's `worstDegraded` rule).
    turn.degraded = { reason: worseReason(turn.degraded?.reason, ev.reason) }
  }
}

// How many earlier turns travel with a follow-up request. The backend truncates again on its own
// (`MAX_HISTORY_TURNS`) -- it does not trust the caller; truncating here just avoids stuffing turns into the body that are known to be discarded.
const MAX_HISTORY_TURNS = 6

// The options of a real-mode ask. CLI mode (route B) does not read `history` -- that path has its own
// `--resume` and the server remembers the session. Sending it anyway is harmless (the backend reads it
// only on route A) and saves a branch where two switches depend on each other.
function askOptions(
  state: {
    cliMode: boolean
    selectedKb: string | null
    threadId: string | null
    codeSearch: boolean
  },
  history: AskHistoryTurn[],
): NonNullable<Parameters<typeof streamAsk>[5]> {
  return {
    ...(state.cliMode && state.selectedKb
      ? { kb: state.selectedKb, cliMode: true, threadId: state.threadId ?? undefined }
      : {}),
    ...(history.length ? { history } : {}),
    codeSearch: state.codeSearch,
  }
}

// The turns that may be replayed to the model. **Unfinished ones are excluded**: on screen those carry their own
// mark and the reader knows they are unfinished, but that mark does not exist once replayed into the history -- the model takes half a sentence as the previous turn's conclusion and builds on it.
//
// Two criteria, not three: a refused turn (`refusal`) happens before the stream opens and has not a single
// character, so `t.answer` already stops it; adding `!t.refusal` would be a dead condition no test could kill. The
// one that genuinely needs its own criterion is `failure` -- a turn that died mid-stream **does** have half an answer.
function replayableTurns(turns: AssistantTurn[]): AskHistoryTurn[] {
  return turns
    .filter((t) => t.answer && !t.failure)
    .slice(-MAX_HISTORY_TURNS)
    .map((t) => ({ question: t.question, answer: t.answer }))
}

// One translated column's lifecycle for the open document.
export interface TranslationState {
  body?: string
  model?: string
  loading: boolean
  unavailable?: boolean
  error?: string
}

interface KbState {
  tree: TreeNode[]
  treeLoading: boolean
  current: KbDocument | null
  selectedLangs: Lang[]
  translations: Partial<Record<Lang, TranslationState>>
  loadingDoc: boolean
  query: string
  results: SearchResult | null
  searching: boolean
  assistant: AssistantTurn[]
  asking: boolean
  deepSearch: boolean
  codeSearch: boolean
  error: string | null
  refresh: KbRefreshStatus | null
  refreshMerged: boolean
  // The refresh-status poll gave up after repeated failed reads: `refresh` is the last status it
  // got and nothing updates it any more, so the page must not present it as live.
  refreshPollStopped: boolean
  // Route B (design 2026-07-15 §8): the CLI-capable plugin-KBs, the selected one, and the CLI-mode
  // toggle that appears once one is selected. `threadId` is minted per CLI conversation so the backend
  // can map it to a native `claude --resume` session for multi-turn context.
  pluginKbs: PluginKbInfo[]
  selectedKb: string | null
  cliMode: boolean
  threadId: string | null
}

export const useKbStore = defineStore('kb', {
  state: (): KbState => ({
    tree: [],
    treeLoading: false,
    current: null,
    selectedLangs: ['en'],
    translations: {},
    loadingDoc: false,
    query: '',
    results: null,
    searching: false,
    assistant: [],
    asking: false,
    deepSearch: false,
    codeSearch: false,
    error: null,
    refresh: null,
    refreshMerged: false,
    refreshPollStopped: false,
    pluginKbs: [],
    selectedKb: null,
    cliMode: false,
    threadId: null,
  }),

  getters: {
    // The columns to render: the source language always, plus every selected language.
    columns: (s): Lang[] => (s.current ? columnsFor(s.selectedLangs, s.current.sourceLang) : []),
  },

  actions: {
    // Choose the provider before first use (the `mock | real` seam). Resets the cached instance.
    useProvider(mode: ProviderMode) {
      kbMode = mode
      kb = null
      // A poll started under the previous mode would keep reading the other backend's status and
      // write its tree over this provider's.
      stopRefreshPoll()
      this.refresh = null
      this.refreshMerged = false
      this.refreshPollStopped = false
    },

    // The manual escalation trigger (design 2026-07-14 §2.4) — persists across turns until toggled
    // again, unlike the transient per-turn `status`.
    setDeepSearch(value: boolean) {
      this.deepSearch = value
    },

    // Only an admin can actually use it (the backend checks). What is stored here is the user's intent; the permission decision is isAdmin in the auth store.
    setCodeSearch(value: boolean) {
      this.codeSearch = value
    },

    // Route B (design 2026-07-15 §8): load the CLI-capable plugin-KBs for the dropdown (fail-soft → []).
    async loadPluginKbs() {
      this.pluginKbs = await fetchPluginKbs(sessionToken())
    },

    // Selecting a plugin-KB resets CLI mode + any live thread (a new scope starts a fresh conversation).
    setSelectedKb(id: string | null) {
      this.selectedKb = id
      this.cliMode = false
      this.threadId = null
    },

    // Turning CLI mode ON mints a fresh conversation thread (mapped server-side to a native
    // `claude --resume` session); turning it OFF clears it. The two modes are mutually exclusive
    // (route B ignores `codeSearch` — the panel disables the switch under CLI mode, design
    // 2026-08-11 §I2), so turning CLI mode on also clears any pending code-search intent. Clearing
    // it here — not just at the `ask()` send site — keeps the switch itself honest: it renders OFF
    // (not ON-and-greyed) the moment CLI mode takes over, instead of showing a state the request
    // no longer carries.
    setCliMode(value: boolean) {
      this.cliMode = value
      this.threadId = value ? newThreadId() : null
      if (value) {
        this.codeSearch = false
      }
    },

    async loadTree() {
      this.error = null
      this.treeLoading = true
      try {
        this.tree = await provider().browse()
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err)
      } finally {
        this.treeLoading = false
      }
      void this.loadRefreshStatus()
    },

    // Trigger a manual refresh (the revocation/freshness escape hatch). `merged` means a refresh
    // was already in flight and this click joined it — the UI says so instead of pretending.
    async refreshNow() {
      if (kbMode !== 'real') {
        return
      }
      try {
        const status = await triggerRefresh(sessionToken)
        this.refresh = status
        this.refreshMerged = status.merged === true
        this.watchRefresh()
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err)
      }
    },

    async loadRefreshStatus() {
      if (kbMode !== 'real') {
        return
      }
      try {
        this.refresh = await fetchRefreshStatus(sessionToken)
        this.refreshPollStopped = false
        if (this.refresh.state !== 'idle') {
          this.watchRefresh()
        }
      } catch {
        // The status line is decorative — never break the reader over it.
      }
    },

    // Poll ONLY while a refresh is queued/running (idle = zero polling), then reload the tree.
    // A failed status read keeps the last status and backs off (the wait doubles per consecutive
    // failure, capped); after REFRESH_POLL_MAX_FAILURES in a row the poll gives up, so an endpoint
    // that stays down is not hit every few seconds for as long as the page is open, and
    // `refreshPollStopped` tells the page the kept status is stale. The next `loadRefreshStatus` or
    // `refreshNow` starts it again.
    watchRefresh() {
      if (pollTimer !== null) {
        return
      }
      this.refreshPollStopped = false
      const generation = pollGeneration
      let failures = 0
      const schedule = () => {
        const wait = Math.min(REFRESH_POLL_MS * 2 ** failures, REFRESH_POLL_MAX_MS)
        pollTimer = window.setTimeout(() => void tick(), wait)
      }
      const tick = async () => {
        try {
          const status = await fetchRefreshStatus(sessionToken)
          if (generation !== pollGeneration) return
          this.refresh = status
          failures = 0
        } catch {
          if (generation !== pollGeneration) return
          failures += 1
          if (failures >= REFRESH_POLL_MAX_FAILURES) {
            pollTimer = null
            this.refreshPollStopped = true
            return
          }
          schedule()
          return
        }
        if (this.refresh.state !== 'idle') {
          schedule()
          return
        }
        pollTimer = null
        this.refreshMerged = false
        try {
          const tree = await provider().browse()
          if (generation === pollGeneration) this.tree = tree
        } catch {
          // tree reload after refresh is best-effort
        }
      }
      schedule()
    },

    async openDocument(id: string) {
      this.loadingDoc = true
      this.error = null
      try {
        this.current = await provider().getDocument(id)
        // Translations are per-document: drop the previous document's columns, then lazily fill
        // every still-selected language the new document doesn't already provide.
        this.translations = {}
        for (const lang of this.selectedLangs) {
          void this.loadTranslation(lang)
        }
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err)
      } finally {
        this.loadingDoc = false
      }
    },

    // Multi-select language toggle (spec kb-ai-translation §4). The source language is always on;
    // selecting another language lazily fetches its AI translation for the open document.
    toggleLang(lang: Lang) {
      const source = this.current?.sourceLang ?? 'en'
      if (lang === source) {
        return
      }
      if (this.selectedLangs.includes(lang)) {
        this.selectedLangs = this.selectedLangs.filter((l) => l !== lang)
        delete this.translations[lang]
      } else {
        this.selectedLangs = [...this.selectedLangs, lang]
        void this.loadTranslation(lang)
      }
    },

    async loadTranslation(lang: Lang) {
      const doc = this.current
      // A body the document already has (the mock corpus is trilingual) needs no AI translation.
      if (!doc || lang === doc.sourceLang || doc.body[lang]) {
        return
      }
      this.translations[lang] = { loading: true }
      try {
        const t = await fetchTranslation(doc.id, lang, sessionToken)
        // The document may have changed while translating — only attach to the same doc.
        if (this.current?.id === doc.id) {
          this.translations[lang] = { body: t.body, model: t.model, loading: false }
        }
      } catch (err) {
        if (this.current?.id === doc.id) {
          this.translations[lang] = {
            loading: false,
            unavailable: err instanceof TranslationUnavailable,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }
    },

    async runSearch(text: string) {
      this.query = text
      if (!text.trim()) {
        this.results = null
        return
      }
      this.searching = true
      this.error = null
      try {
        this.results = await provider().search(text)
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err)
        // `query` was assigned at the top of this action, BEFORE the await, so leaving the previous
        // search's hits in place produces a header that counts them and names a query that never
        // returned them: "5 result(s) for 'Mandate'" above five SEPA rows, with nothing on screen
        // saying the request failed. That is the same unavailable-read-as-answer shape the degraded
        // caveat exists for (design 2026-08-04 §6.1), except here it is a total failure being
        // rendered as a complete answer. Null is the only value the header cannot lie about.
        this.results = null
      } finally {
        this.searching = false
      }
    },

    // The grounded assistant turn (spec §3/§8). In `real` mode we stream the answer from our own
    // backend (which proxies Claude — the store never touches Anthropic and sends no identity, only
    // the bearer the BFF already uses). In `mock` mode we keep the offline, scripted-but-grounded
    // template so the demo runs with no backend. Either way the store can't tell which model answered.
    async ask(question: string) {
      if (!question.trim()) {
        return
      }
      this.asking = true
      this.error = null
      // Computed before this turn is pushed, so this turn structurally cannot enter its own history.
      const history = replayableTurns(this.assistant)
      // Push the turn first, then mutate it through the store array index so streamed tokens are reactive.
      this.assistant.push({ question, answer: '', citations: [] })
      const idx = this.assistant.length - 1
      try {
        if (kbMode === 'real') {
          const token = demoToken(useAuthStore().currentUser?.username)
          // 8 = the multi-query retrieval budget (the backend merges clause/keyword variants and
          // diversifies across documents before generation).
          await streamAsk(
            question,
            8,
            token,
            (ev) => applyAskEvent(this.assistant[idx], ev),
            this.deepSearch,
            askOptions(this, history),
          )
        } else {
          const result = await provider().search(question)
          const answer = composeAnswer(question, result.chunks)
          this.assistant[idx].answer = answer.text
          this.assistant[idx].citations = answer.citations
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        this.error = detail
        const kind = err instanceof KbAskError ? refusalKindFor(err.status) : null
        if (kind) {
          // A refusal, not a failure to answer: render the backend's sentence, not a generic apology
          // that sends the reader looking for a problem in the wrong place.
          this.assistant[idx].refusal = { kind, detail }
        } else {
          // Recorded unconditionally, **regardless** of whether any characters arrived this turn: `if (!answer)` left
          // a turn that broke off mid-stream with no mark at all, leaving half a sentence on screen posing as a finished reply.
          this.assistant[idx].failure = { detail }
        }
      } finally {
        this.asking = false
        this.assistant[idx].status = undefined
      }
    },

    // Open a citation in the reader (resolve → open the cited document, switch to its source language).
    async openCitation(documentId: string) {
      // KnowledgeView renders the search results ahead of the document, so with hits still on
      // screen the opened citation would not show and the click would look like a no-op.
      this.results = null
      await this.openDocument(documentId)
    },
  },
})
