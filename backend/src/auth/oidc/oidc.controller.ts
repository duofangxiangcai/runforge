import { userRef } from '../../core/logging/user-ref'
import {
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuthAccountStore } from '../../core/governance/auth-account.store'
import { UsersService } from '../../users/users.service'
import { GroupRoleStore } from '../group-role.store'
import { roleForGroups } from './group-role'
import { isLoginAllowed, sideFor } from './oidc.config'
import { OidcService } from './oidc.service'
import { localLoginEnabled } from '../local-login'
import { errorMessage } from '../../core/util/error-message'
import { Public } from '../../core/governance/public.decorator'
import { flowCookieOptions } from '../../core/http/flow-cookie'

const FLOW_COOKIE = 'oidc_flow'
const TICKET_COOKIE = 'oidc_ticket'
const LANDING = '/auth/callback'
const DENIED = '/login?sso=denied'

// The Keycloak-brokered sign-in face (Entra reached through the realm's federation). Backend-driven
// Authorization Code + PKCE: the browser only follows redirects; the client secret and all Entra
// tokens stay here. A successful, allow-listed login auto-provisions a Viewer (side from the email
// domain) and hands the public profile to the SPA via a one-shot httpOnly ticket cookie, whose
// redemption (`complete`) opens the session and returns its token. Every failure is a single
// generic redirect, no leak.
@Public('login')
@Controller('auth/oidc')
export class OidcController {
  private readonly logger = new Logger(OidcController.name)

  constructor(
    private readonly oidc: OidcService,
    private readonly accounts: AuthAccountStore,
    private readonly groupRoles: GroupRoleStore,
    private readonly users: UsersService,
  ) {}

  private cookieOpts() {
    return flowCookieOptions(this.oidc.config().redirectUri)
  }

  // The login page's one probe: whether to show the SSO button (`enabled`) and the password form
  // (`localLogin`). The password flag rides here so the page needs no second public route.
  @Get('enabled')
  enabled(): { enabled: boolean; localLogin: boolean } {
    return { enabled: this.oidc.enabled(), localLogin: localLoginEnabled() }
  }

  // Redirect handlers take `@Res()` WITHOUT passthrough and end the response themselves (res.redirect),
  // so Nest does not also try to send a body. `complete` keeps passthrough:true — it returns JSON.
  @Get('start')
  async start(@Res() res: Response): Promise<void> {
    if (!this.oidc.enabled()) {
      res.redirect(DENIED)
      return
    }
    try {
      const { url, flowId } = await this.oidc.startUrl()
      res.cookie(FLOW_COOKIE, flowId, this.cookieOpts())
      res.redirect(url)
    } catch (err) {
      // The redirect stays generic; the cause goes to the log, so an unreachable realm is not
      // indistinguishable from a deliberate denial.
      this.logger.warn(`oidc start failed: ${errorMessage(err)}`)
      res.redirect(DENIED)
    }
  }

  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    const flowId = req.cookies?.[FLOW_COOKIE] as string | undefined
    res.clearCookie(FLOW_COOKIE, this.cookieOpts())
    if (!this.oidc.enabled()) {
      res.redirect(DENIED)
      return
    }
    // Set once the claims are known, so a later failure can be logged by pseudonym and an error
    // message that quotes the address (a local-account collision does) is scrubbed of it.
    let email: string | undefined
    try {
      const cfg = this.oidc.config()
      // Build the callback URL from the CONFIGURED redirect URI plus the incoming query — never from
      // the Host header, which is attacker-controlled. openid-client checks `state` against this URL.
      const currentUrl = new URL(cfg.redirectUri)
      currentUrl.search = new URL(req.url, 'https://placeholder').search

      const claims = await this.oidc.handleCallback(flowId, currentUrl)
      email = claims.email
      const side = sideFor(cfg, claims.email, claims.groups)
      const allowed = isLoginAllowed(cfg, claims.email)
      if (!allowed || !side) {
        this.logger.warn(
          { userRef: userRef(claims.email) },
          allowed
            ? 'oidc sign-in refused: groups name both sides'
            : 'oidc sign-in refused: email domain not allowed',
        )
        res.redirect(DENIED)
        return
      }
      // A member archived on the Users page signs in no more, before any account row is touched.
      if (await this.accounts.isMemberArchived({ username: claims.email })) {
        this.logger.warn(
          { userRef: userRef(claims.email) },
          'oidc sign-in refused: member archived',
        )
        res.redirect(DENIED)
        return
      }
      const role = roleForGroups(claims.groups, await this.groupRoles.mapping())
      const profile = await this.accounts.upsertSsoAccount({
        username: claims.email,
        name: claims.name,
        side,
        role,
        groups: claims.groups,
      })
      // The directory is ancillary: a failed write there should not lock the person out of the login.
      // The failure is visible in the log (warn level), so no signal is lost — it merely does not block
      // this login. Operations can look it up afterwards instead of staying silent forever.
      try {
        await this.users.ensureFromSso(claims.email, claims.name, role)
      } catch (err) {
        const message = errorMessage(err)
        this.logger.warn({ userRef: userRef(claims.email) }, `ensureFromSso failed: ${message}`)
      }
      res.cookie(TICKET_COOKIE, this.oidc.issueTicket(profile), this.cookieOpts())
      res.redirect(LANDING)
    } catch (err) {
      // Flow, token, claim, account and mapping failures all end in the same generic redirect; the
      // log is where they differ.
      const message = email ? errorMessage(err).split(email).join('<user>') : errorMessage(err)
      this.logger.warn(email ? { userRef: userRef(email) } : {}, `oidc callback failed: ${message}`)
      res.redirect(DENIED)
    }
  }

  @Post('complete')
  @HttpCode(200)
  complete(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ticket = req.cookies?.[TICKET_COOKIE] as string | undefined
    const user = this.oidc.redeemTicket(ticket)
    res.clearCookie(TICKET_COOKIE, this.cookieOpts())
    if (!this.oidc.enabled() || !user) {
      throw new UnauthorizedException('No pending sign-in')
    }
    // The SSO sign-in ends in the same server-side session the password login opens: the SPA has no
    // other way to obtain a bearer, since none is derivable from the user name.
    return { ok: true, user, token: this.accounts.openSession(user) }
  }
}
