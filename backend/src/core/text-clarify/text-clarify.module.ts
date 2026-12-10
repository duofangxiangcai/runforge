import { Module } from '@nestjs/common'
import { TextGenModule } from '../textgen/textgen.module'
import { ClarifyService } from './clarify.service'

@Module({
  imports: [TextGenModule],
  providers: [ClarifyService],
  exports: [ClarifyService],
})
export class TextClarifyModule {}
