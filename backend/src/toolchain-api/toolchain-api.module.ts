import { Module } from '@nestjs/common'
import { HacModule } from '../engine/hac/hac.module'
import { ToolchainRunsController } from './toolchain-runs.controller'

// The toolchain page's REST routes (a BFF over HAC, like the other a-class API modules). Kept out of
// packs/pkt: a pack only reaches the platform through PH (FF-10).
@Module({ imports: [HacModule], controllers: [ToolchainRunsController] })
export class ToolchainApiModule {}
