import { Injectable } from '@nestjs/common'
import { NotificationDrainService } from './notification-drain.service'
import { NotificationRepo } from './notification.repo'
import type { NotificationEvent, NotificationPort, QueryRunner } from './notification.port'

@Injectable()
export class OutboxNotificationAdapter implements NotificationPort {
  constructor(
    private readonly repo: NotificationRepo,
    private readonly drain: NotificationDrainService,
  ) {}

  async publish(event: NotificationEvent, runner?: QueryRunner): Promise<void> {
    // The duplicate return value is dropped on purpose: the caller is a retried sweep tick, and
    // raising would make a notification able to fail the business action it describes.
    await this.repo.publish(event, runner)
    this.drain.drainSoon()
  }
}
