import { userRef } from '../core/logging/user-ref'
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { AuthAccountStore, type MembershipAccount } from '../core/governance/auth-account.store'
import { memberEmailFor } from '../notification/audience-resolution'
import { UsersService } from '../users/users.service'
import { errorMessage } from '../core/util/error-message'

// Every login account needs a member row in `users`: the notification inbox, project membership and
// every `user:` audience find a person through that row, by the email `memberEmailFor` derives from
// the account. A local `auth_user` row without one signs in and is then refused (403) on every inbox
// call. SSO accounts get theirs at sign-in (`UsersService.ensureFromSso`); local accounts come from
// the demo seed or from a row written straight into `auth_user`, and neither path wrote a member
// row (the demo accounts only had one because `reconcileRealUsers` happens to name the same three).
//
// So at boot, after the seed: every local account gets its member row if none holds its email, with
// the account's own server-held name and role, never touching a row that exists (the Users page owns
// it) and never reviving an archived one. Then every account, local or SSO, that still has no live
// member row is logged as a warning by name, which is the one place that gap is visible before
// somebody hits it, and so is every set of accounts that map to one member email and therefore
// share one member row.
//
// Its own provider rather than a step of either bootstrap hook: the two tables are created by two
// different modules' hooks, whose order Nest does not promise, so this asks both owners for their
// table explicitly and depends on neither having run first.
@Injectable()
export class MemberProvisioning implements OnApplicationBootstrap {
  private readonly logger = new Logger(MemberProvisioning.name)

  constructor(
    private readonly accounts: AuthAccountStore,
    private readonly users: UsersService,
  ) {}

  // Never throws. A bootstrap hook that throws aborts the boot, and a backend that cannot boot
  // restarts into the same failure: a crash loop costs everyone everything, while a missing member
  // row costs one person their inbox. So a failure is logged as an error and the boot goes on.
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.provision()
    } catch (err) {
      this.logger.error(
        'Member provisioning for login accounts failed, boot continues without it: ' +
          errorMessage(err),
      )
    }
  }

  private async provision(): Promise<void> {
    await this.users.ensureTables()
    await this.accounts.ready()

    const accounts = await this.accounts.membershipAccounts()
    let created = 0
    for (const account of accounts) {
      if (account.authSource !== 'local') continue
      if (await this.users.ensureMember(memberEmailFor(account), account.name, account.role)) {
        created++
      }
    }
    if (created > 0) {
      this.logger.log(`Provisioned ${created} member row(s) for local login accounts`)
    }

    const byEmail = new Map<string, MembershipAccount[]>()
    for (const account of accounts) {
      const email = memberEmailFor(account)
      byEmail.set(email, [...(byEmail.get(email) ?? []), account])
    }

    const live = new Set((await this.users.findAll()).map((u) => u.email.toLowerCase()))
    for (const [email, holders] of byEmail) {
      const refs = {
        accountRefs: holders.map((a) => `${userRef(a.username)} (${a.authSource})`),
        memberRef: userRef(email),
      }
      // Two accounts behind one email share one member row: one inbox, one set of project
      // memberships, and every `user:` notification addressed to either reaches both.
      if (holders.length > 1) {
        this.logger.warn(
          refs,
          'Login accounts all map to one member email: they share one inbox, ' +
            'one set of project memberships and every notification addressed to any of them.',
        )
      }
      if (live.has(email)) continue
      this.logger.warn(
        refs,
        'Login account has no live member row for its member email (missing or archived): ' +
          'it can sign in, but its inbox answers 403 and it cannot be addressed or added to a ' +
          'project until the Users page has a row for it.',
      )
    }
  }
}
