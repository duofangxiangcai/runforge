export type ClarifyTurn =
  | { role: 'draft'; text: string } // always transcript[0]: the original draft
  | { role: 'question'; text: string } // a question the model asked
  | { role: 'answer'; text: string } // the user's answer to it

export type ClarifyRoundResult =
  | { phase: 'question'; question: string }
  | {
      phase: 'done'
      clarifiedText: string
      // null = protocol parse failed, consistency was never checked (NOT "checked, no issues found")
      consistencyCheck: {
        reconstructedIntent: string
        differences: string[] // empty = checked, no meaningful drift found
      } | null
    }
