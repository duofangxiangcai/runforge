import { Injectable } from '@nestjs/common'
import { TextGenerationService } from '../core/textgen/textgen.service'
import type { Coverage, DecomposeResult, Phase, Question, Round } from './requirement.model'
import {
  DECOMPOSE_SYSTEM,
  interrogateSystemPrompt,
  parseDecomposeOutput,
  parseInterrogateOutput,
  renderSessionForPrompt,
  withWorkspace,
} from './requirement-ai'

// Dedicated interrogation/decompose engine. Borrows from ClarifyService: injects a safe hardcoded
// system prompt, the renderTranscript style, and fault-tolerant parsing (fail-open). The difference:
// the output is structured JSON (batched questions+options+coverage / structured decomposition),
// not the two-line protocol.
//
// Since 2026-08-03: sessions with a workspace attached go through generateInWorkspace — the model
// uses its own Read/Grep/Glob in that directory to dig through the repo and attachments before
// answering. Sessions without a workspace behave exactly as before.
@Injectable()
export class RequirementInterrogationService {
  constructor(private readonly textgen: TextGenerationService) {}

  async interrogate(input: {
    originalText: string
    rounds: Round[]
    phase: Phase
    workspaceDir?: string
  }): Promise<{ coverage: Coverage; questions: Question[] }> {
    const raw = await this.generate(
      interrogateSystemPrompt(input.phase === 'goal_gate'),
      renderSessionForPrompt(input.originalText, input.rounds),
      input.workspaceDir,
    )
    return parseInterrogateOutput(raw)
  }

  async decompose(input: {
    originalText: string
    rounds: Round[]
    workspaceDir?: string
  }): Promise<DecomposeResult> {
    const raw = await this.generate(
      DECOMPOSE_SYSTEM,
      renderSessionForPrompt(input.originalText, input.rounds),
      input.workspaceDir,
    )
    return parseDecomposeOutput(raw)
  }

  private generate(system: string, userText: string, workspaceDir?: string): Promise<string> {
    const hasWorkspace = workspaceDir !== undefined && workspaceDir.trim() !== ''
    const prompt = withWorkspace(system, hasWorkspace)
    return hasWorkspace
      ? this.textgen.generateInWorkspace(prompt, userText, workspaceDir as string, {
          purpose: 'requirement-workspace',
        })
      : this.textgen.generate(prompt, userText, { purpose: 'textgen:requirement-interrogation' })
  }
}
