import { ApiError, apiFetch } from '@/api'
import type { Lang } from './contract'

// Lazily AI-translated document body (spec 2026-06-10-kb-ai-translation-cache). The backend caches
// per (document, language) keyed by content hash, so a hit is instant and an edited document
// re-translates automatically; 503 means no model is configured (the tab greys out).

export interface KbTranslation {
  lang: Lang
  body: string
  model: string
  translatedAt: string
  cached: boolean
  provenance: 'ai-generated'
}

export class TranslationUnavailable extends Error {}

export async function fetchTranslation(
  documentId: string,
  lang: Lang,
  token: () => string | null,
): Promise<KbTranslation> {
  try {
    return await apiFetch<KbTranslation>(
      `/api/kb/documents/${encodeURIComponent(documentId)}/translation`,
      { query: { lang }, token, errorText: 'status' },
    )
  } catch (e) {
    if (e instanceof ApiError && e.status === 503) {
      throw new TranslationUnavailable('translation model not configured')
    }
    throw e
  }
}
