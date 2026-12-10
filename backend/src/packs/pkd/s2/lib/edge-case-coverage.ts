import { maskJavaComments } from './java-source'
import { unescapeLiteral } from './text-util'
import { escapeRegExp } from '../../../lib/util'

/**
 * Whether a module's tests carry the spec edge cases (EC-n) of the specs it fulfils (report C fix 4,
 * report B fix 8). AIWB-9: station 0 accepted EC-1 to EC-8, EC-4 was the round-1 blocker of human
 * review, and the Java member's reviewer named four more untested; no gate read an edge case.
 *
 * An edge case is carried by a test whose title names its id as a whole token (a TS/JS `it`, `test`
 * or `describe` title, a JUnit `@DisplayName`), or by a JUnit test method whose name holds the id as
 * a word (`ec4_lookupPending`, `lookupEc4Pending`). The readers are literal and line based, like the
 * scenario title readers: a computed title or one on the line after `it(` is not read.
 */

export interface TestTitles {
  titles: string[]
  methods: string[]
}

const JS_SOURCE = /\.[cm]?[jt]sx?$/
const JVM_SOURCE = /\.(java|kt)$/

// A test or suite call with a literal title; `x`-prefixed and `.skip` calls never run, so they carry
// nothing. A template literal with a substitution is a computed title and is not read.
const JS_TITLE =
  /(?<![\w$.])(describe|context|it|test|specify|fdescribe|fit|xdescribe|xit)(\.(?:only|skip))?\s*\(\s*(['"`])((?:\\[^\n]|(?!\3)[^\\\n])*)\3/g
const DISPLAY_NAME = /@DisplayName\s*\(\s*"((?:\\.|[^"\\\n])*)"\s*\)/g
// JUnit 5 test methods return void; a test file's other methods are helpers whose name carries an
// id only by intent, which is as good a carrier as a test of their own would be.
const VOID_METHOD = /\bvoid\s+([A-Za-z_$][\w$]*)\s*\(/g

/** The test titles and test method names of one test source. */
export function testTitlesOf(path: string, source: string): TestTitles {
  if (JVM_SOURCE.test(path)) {
    const masked = maskJavaComments(source)
    return {
      titles: [...masked.matchAll(DISPLAY_NAME)].map((m) => m[1].replace(/\\(.)/g, '$1')),
      methods: [...masked.matchAll(VOID_METHOD)].map((m) => m[1]),
    }
  }
  if (!JS_SOURCE.test(path)) return { titles: [], methods: [] }
  const titles: string[] = []
  for (const [, call, modifier, quote, body] of source.matchAll(JS_TITLE)) {
    if (call.startsWith('x') || modifier === '.skip') continue
    if (quote === '`' && body.includes('${')) continue
    titles.push(unescapeLiteral(body))
  }
  return { titles, methods: [] }
}

// Whether `text` names `id` as a whole token: `EC-1` is not named by `EC-10`.
const namesId = (text: string, id: string): boolean =>
  new RegExp(`(?<![\\w-])${escapeRegExp(id)}(?![\\w-])`, 'i').test(text)

// Whether a method name carries `id` (`EC-4`) as a word: camel humps and underscores split the name,
// so `ec4_lookup`, `ec_4_lookup`, `lookupEc4Pending` and `EC4Window` do, and `spec4Holds` does not.
function methodCarries(method: string, id: string): boolean {
  const parts = /^([A-Za-z]+)-(\d+)$/.exec(id)
  if (parts === null) return false
  const words = method.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return new RegExp(`(?:^|_)${parts[1].toLowerCase()}_?${parts[2]}(?:_|$)`).test(words)
}

/** The ids of `ids` a test title or a test method name carries, in the order of `ids`. */
export function carriedEdgeCases(ids: readonly string[], read: TestTitles): string[] {
  return ids.filter(
    (id) =>
      read.titles.some((title) => namesId(title, id)) ||
      read.methods.some((method) => methodCarries(method, id)),
  )
}
