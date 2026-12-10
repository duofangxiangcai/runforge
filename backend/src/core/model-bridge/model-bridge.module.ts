import { Module } from '@nestjs/common'
import { ModelBridgeController } from './model-bridge.controller'

/** The model bridge's one route (`model-bridge.ts`); it holds no state of its own. */
@Module({ controllers: [ModelBridgeController] })
export class ModelBridgeModule {}
