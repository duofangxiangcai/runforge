/**
 * i18n shared types.
 *
 * The app uses vue-i18n. Messages are plain nested trees keyed by a namespace per
 * view; `useI18n().t('home.title')` resolves them with dot-paths and falls back to English.
 *
 * A Chinese text not translated yet: `zh` carries the English string, written out under the same
 * key, and a comment says so. Never a guessed Chinese text, never the `en` object reused, never a
 * missing key. The key sets stay equal (the parity specs), and the translation pass (branch
 * `translate`) finds these texts by their being equal to `en`. Per-catalog parity specs forbid a
 * `zh` text equal to `en` unless the key is explicitly allow-listed with a reason.
 */
export type Locale = 'en' | 'de' | 'zh'

/** A namespaced message tree for one locale, e.g. `{ home: { title: 'Home' } }`. */
export type Messages = Record<string, unknown>

/** One feature/view contributes the same namespace in all three locales. */
export type LocaleModule = Record<Locale, Messages>
