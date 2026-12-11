// The inner loop: one CLI session in which a coordinator loops an `author` against read-only
// reviewer(s) on a different model (alias wb-inner-review). The registry row says whether it runs
// (`tuning.innerLoop`); the stations/lanes are data the caller passes in `AttemptContext`, so nothing
// here names a station (FF-02). The system launches the CLI and leaves; the loop never replaces the
// outer gate (K-123) and RNR stops it at INNER_REVISION_CAP revisions.

export const COORDINATOR_AGENT = 'coordinator'
export const AUTHOR_AGENT = 'author'
export const REVIEWER_AGENT = 'reviewer'
/** Every lane reviewer's agent name starts with this, followed by the lane's name. */
export const LANE_REVIEWER_PREFIX = 'review-'
/** The one review subagent of a panel-lanes loop on Claude Code: it runs `panelCommand`. */
export const PANEL_REVIEWER_AGENT = `${LANE_REVIEWER_PREFIX}panel`

/** Revisions after which the inner loop hands an attempt still red to the outer gate (RNR stops it). */
export const INNER_REVISION_CAP = 5

export interface InnerReviewLane {
  readonly name: string
  readonly prompt: string
}

// Last match wins in opencode, so the wildcard deny comes FIRST and the allows after it. The `.env`
// denies come after `read: allow`. `grep` is absent on purpose: its permission is matched on the
// search pattern, not the file, so it would print `.env` contents (measured, opencode 1.18.11).
const READ_ONLY = {
  read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
  glob: 'allow',
  list: 'allow',
}

const REQUEST_NOTE = 'the request as you received it'

const coordinatorPrompt = (): string =>
  `You coordinate this work. You write nothing yourself.

1. Send ${REQUEST_NOTE}, exactly, to the \`${AUTHOR_AGENT}\` subagent with the task tool.
2. When the author returns, start a NEW task for the \`${REVIEWER_AGENT}\` subagent. Never pass task_id to the reviewer: every review starts without memory of an earlier one. Name the files it must read.
3. If the reviewer answers PASS, stop and reply with its answer.
4. If the reviewer answers FAIL, send its findings, unedited, to the author. You may pass the author's earlier task_id so it keeps its context. Then go back to step 2.

If the reviewer or the author task itself fails (an error instead of an answer), stop and reply with that error. Do not retry it.

Keep going until the reviewer answers PASS. The run is stopped from outside when its time is up.`

const reviewerPrompt = (findWith: string): string =>
  `You review an Agent's output. You can only read.
Read every file you are pointed to from disk; judge what is on disk, not what anyone says about it. Skip a named file that does not exist.
Answer PASS or FAIL on the first line. After FAIL, give one finding per line, each naming the file and what is wrong against the request.
Judge by reading only. Do not answer FAIL for what only running the code can show (tests, lint, types): the gates check those after you. Use ${findWith} to find files.`

export const laneCoordinatorPrompt = (lanes: readonly InnerReviewLane[]): string =>
  `You coordinate this work. You write nothing yourself.
1. Send ${REQUEST_NOTE}, exactly, to the \`${AUTHOR_AGENT}\` subagent with the task tool.
2. When the author returns, start a NEW task for EVERY reviewer below that is not yet green (in the first round, every reviewer), all in one step, never passing task_id. Tell each to read the review material under \`.harness/\` and the files the author says it changed. Do not pass on the author's description of its work.
3. A reviewer's answer is red when it has at least one finding of severity blocker or major, and green otherwise: minor findings alone are green. Its first line is \`VERDICT: green\` or \`VERDICT: red\`.
4. If any reviewer answers \`VERDICT: red\`, send the findings of every red reviewer, unedited, to the author. You may pass the author's earlier task_id so it keeps its context. Then go back to step 2.
5. If every reviewer that judged is green, in this round or an earlier one, stop and reply with one line per reviewer: its name and the first line of its green answer.
6. If no reviewer judged, stop and reply that the review could not run.
If the author task itself fails (an error instead of an answer), stop and reply with that error. Do not retry it.
Keep going until the reviewers are green. The run is stopped from outside when its time is up.
The reviewers: ${lanes.map((l) => LANE_REVIEWER_PREFIX + l.name).join(', ')}`

// Claude Code names its subagent tool `Agent` and backgrounds a subagent unless told not to. A revision
// continues the same author with SendMessage and the coordinator ends its turn: the CLI starts its next
// turn with the author's completion notification (measured, design record 2026-11-09).
const continueAuthor =
  'Send it with SendMessage to the author you started in step 1 (to: the agentId its Agent result named). Then end your turn without any other tool call: the author works on in the background and a new turn starts when it is done. If SendMessage fails, start a fresh author with a new Agent call instead.'

export const panelCoordinatorPrompt = (panelCommand: string): string =>
  `You coordinate this work. You write nothing yourself, and you read nothing: you have no Read or Glob tool. Start the author at once, as your first action.
1. Start the \`${AUTHOR_AGENT}\` subagent with the Agent tool, with run_in_background set to false, and the message "Do the work." Its own instructions already carry the whole request.
2. When the author returns, start the \`${PANEL_REVIEWER_AGENT}\` subagent with a new Agent call, with run_in_background set to false, and tell it to run \`${panelCommand}\`. Do not pass anything else.
3. If the last line of its reply is \`INNER PANEL: all green\`, stop and reply with its reply.
4. If the last line starts with \`INNER PANEL: skipped\`, stop and reply with the review's reply: the author raised a question only a person can answer.
5. If the last line starts with \`INNER PANEL: pre-panel red\`, or the reply has a \`# Findings of the red lanes\` section, the author revises. Revise at most ${INNER_REVISION_CAP} times. If the review after the ${INNER_REVISION_CAP}th revision is still red, stop and reply with it. ${continueAuthor}
6. If the last line starts with \`INNER PANEL:\` and names lanes not green, but no lane is red (they could not judge), stop and reply with the review's reply. Do not run the review again.
If the author or the review subagent itself fails (an error instead of an answer), or the review's last line starts with \`INNER PANEL: not run\` twice in a row, stop and reply with that error. Never judge the work yourself.
Otherwise keep going until the review is all green. The run is stopped from outside when its time is up.`

export const singleReviewerCoordinatorPrompt = (): string =>
  `You coordinate this work. You write nothing yourself, and you read nothing: you have no Read or Glob tool. Start the author at once, as your first action.
1. Start the \`${AUTHOR_AGENT}\` subagent with the Agent tool, with run_in_background set to false, and the message "Do the work." Its own instructions already carry the whole request.
2. When the author returns, start the \`${REVIEWER_AGENT}\` subagent with a NEW Agent call, with run_in_background set to false. Never continue an earlier reviewer: every review starts without memory of an earlier one. Name the files it must read.
3. If the first line of the reviewer's answer is PASS, stop and reply with its answer.
4. If the first line is FAIL, the author revises. Revise at most ${INNER_REVISION_CAP} times. If the review after the ${INNER_REVISION_CAP}th revision still answers FAIL, stop and reply with its answer. ${continueAuthor}
5. If the first line is neither PASS nor FAIL, start a new reviewer once more with the same message. If that answer's first line is again neither, stop and reply with it.
If the author or the reviewer itself fails (an error instead of an answer), stop and reply with that error. Do not retry it.
Otherwise keep going until the reviewer answers PASS. The run is stopped from outside when its time is up.`

export { reviewerPrompt }

/** The opencode config's `agent` section for an inner-loop launch. Independence is MGW's rule (checked per call). */
export function innerLoopAgents(
  shape: 'single-reviewer' | 'panel-lanes',
  authorModel: string,
  reviewerModel: string,
  lanes: readonly InnerReviewLane[] = [],
): Record<string, unknown> {
  if (shape === 'panel-lanes') {
    if (lanes.length === 0)
      throw new Error('the inner loop runs lane reviewers, and the launch carried none')
    return {
      [COORDINATOR_AGENT]: {
        mode: 'primary',
        model: authorModel,
        prompt: laneCoordinatorPrompt(lanes),
        permission: { '*': 'deny', task: 'allow', ...READ_ONLY },
      },
      [AUTHOR_AGENT]: {
        mode: 'subagent',
        description: 'Does the work: writes and revises the artefacts the request asks for.',
        model: authorModel,
        permission: { task: 'deny' },
      },
      ...Object.fromEntries(
        lanes.map((lane) => [
          `${LANE_REVIEWER_PREFIX}${lane.name}`,
          {
            mode: 'subagent',
            description: `Read-only reviewer for the lane ${lane.name}.`,
            model: reviewerModel,
            prompt: lane.prompt,
            permission: { '*': 'deny', ...READ_ONLY },
          },
        ]),
      ),
    }
  }
  return {
    [COORDINATOR_AGENT]: {
      mode: 'primary',
      model: authorModel,
      prompt: coordinatorPrompt(),
      permission: { '*': 'deny', task: 'allow', ...READ_ONLY },
    },
    [AUTHOR_AGENT]: {
      mode: 'subagent',
      description: 'Does the work: writes and revises the artefacts the request asks for.',
      model: authorModel,
      permission: { task: 'deny' },
    },
    [REVIEWER_AGENT]: {
      mode: 'subagent',
      description: 'Read-only reviewer. Reads the named files from disk and answers PASS or FAIL.',
      model: reviewerModel,
      prompt: reviewerPrompt('glob and list'),
      permission: { '*': 'deny', ...READ_ONLY },
    },
  }
}
