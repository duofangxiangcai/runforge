import { Module } from '@nestjs/common'
import { registerPktPlugins } from './index'

// Registered at import, before PhModule builds the catalogue in onModuleInit (as PkdModule).
registerPktPlugins()

@Module({})
export class PktModule {}
