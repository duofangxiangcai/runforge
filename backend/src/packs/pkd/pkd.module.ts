import { Module } from '@nestjs/common'
import { registerPkdPlugins } from './index'

// Registered at import, before PhModule builds the catalogue in onModuleInit (PH: packs register at
// module top level).
registerPkdPlugins()

@Module({})
export class PkdModule {}
