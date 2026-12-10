import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Query,
} from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { PromptService } from '../core/prompts/prompt.service'
import { FALLBACK_LOCALE, isLocale, PromptNotFoundError } from '../core/prompts/prompt-shape'
import type { Locale } from '../core/prompts/prompt-shape'

// `apps/prompt` — the thin REST face for out-of-stack callers (DESIGN-0023 §Faces). In-stack TS
// callers skip this and use `PromptService` as a library (no network hop, REQ-0029); this exists for
// anyone reaching the lookup over HTTP. It is read-only (no write path — authoring is external) and,
// like the rest of the platform, deny-by-default: a request must carry a valid token first
// (DESIGN-0014-A). A missing/unknown entry point maps to a clean 404, never a silent empty prompt.
@Controller('prompt')
export class PromptController {
  constructor(
    private readonly prompts: PromptService,
    private readonly auth: AuthService,
  ) {}

  // GET /api/prompt?entry_point=&locale= → { content, locale, source, updated_at, fell_back }.
  @Get()
  read(
    @Query('entry_point') entryPoint: string | undefined,
    @Headers('authorization') authorization?: string,
    @Query('locale') locale?: string,
  ) {
    this.auth.authenticate(AuthService.bearer(authorization))
    // A missing parameter is the caller's error, not a missing prompt: a 400, not the 404 a lookup
    // of `undefined` used to answer. A repeated parameter arrives as an array and is refused too.
    if (typeof entryPoint !== 'string' || entryPoint.trim() === '') {
      throw new BadRequestException('"entry_point" is required.')
    }
    try {
      const resolved = this.prompts.lookup(entryPoint, asLocale(locale))
      return {
        entry_point: resolved.entryPoint,
        content: resolved.content,
        locale: resolved.locale,
        source: resolved.source,
        updated_at: resolved.updatedAt,
        fell_back: resolved.fellBack,
      }
    } catch (error) {
      if (error instanceof PromptNotFoundError) {
        throw new NotFoundException(error.message)
      }
      throw error
    }
  }
}

// Accept only the supported locales; anything else (or absent) defaults to `en`.
function asLocale(value?: string): Locale {
  return isLocale(value) ? value : FALLBACK_LOCALE
}
