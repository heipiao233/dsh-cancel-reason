/**
 * Host half of `dsh-cancel-reason`.
 *
 * A human stopping a command is answered with one question, and the answer is
 * folded into the context of what was stopped — never into a later user prompt.
 * The Harness reports that stop in two shapes, so the plugin hooks both:
 *
 *  - **Foreground command.** Its tool result is still waiting to be committed,
 *    and the shell tool's canonical value carries
 *    `stopped: 'cancelled by the user'`. `tools/post-execute` holds that result,
 *    asks, and appends the answer to the content the model receives.
 *  - **Background job.** Its tool call returned long ago, so the kill arrives as
 *    a `tool-jobs` completion notice in the Agent's next step.
 *    `agent/pre-step` holds that step, asks, and appends the answer to the
 *    notice; the loop then logs the rewritten message, so the reason is durable
 *    and replayable just like the tool result above.
 *
 * Both waits are bounded by the turn's own signal, so stopping the turn ends the
 * question and releases the plain result/notice.
 */
/** Kill reason the job controller records for a human-initiated stop. */
const USER_KILL_REASON = 'cancelled by the user'
/** Question header and text shown by the question composer. */
const HEADER = '取消理由'
const QUESTION = '为什么停止这条命令？'
/** Longest command echoed as the question detail, and longest reason folded in. */
const MAX_COMMAND = 200
const MAX_REASON = 4000
/**
 * Job kinds that run a command line. A killed subagent job reports the same
 * human-kill reason, but it stopped an Agent, not a command.
 */
const SHELL_JOB_KINDS = new Set(['bash', 'pwsh'])

/** The question needs somewhere to ask; the result pipeline needs the tool runtime. */
export const inject = ['tools', 'userQuestions']

export function apply(ctx) {
  /** Completion notices already answered, so a retried step never asks twice. */
  const answered = new Set()

  ctx.on('tools/post-execute', async (exec, result, next) => {
    // A nested dispatch belongs to a composite tool's own program; the caller
    // that would have to wait is that program, not the model.
    if (exec.parent !== undefined) return next()
    if (stoppedReason(result) !== USER_KILL_REASON) return next()
    const decision = await next()
    // A downstream listener may have blocked the result or replaced its
    // canonical value; only plain content can be enriched.
    if (decision.kind !== 'accept') return decision
    if (decision.content === undefined && decision.value !== undefined) return decision
    const reason = await askReason(ctx, {
      agent: exec.agent,
      signal: exec.signal,
      detail: commandCode(exec.arguments, exec.name),
    })
    if (reason === undefined) return decision
    const content = decision.content === undefined ? result.content : decision.content
    return { ...decision, content: [...content, reasonBlock(reason)] }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const notice = findStoppedNotice(decision.messages, answered)
    if (notice === undefined) return decision
    const reason = await askReason(ctx, { agent: payload.agent, signal: payload.signal, detail: notice.detail })
    if (reason === undefined) return decision
    answered.add(notice.id)
    return {
      ...decision,
      messages: decision.messages.map((message) =>
        message.id === notice.id
          ? { ...message, content: [...noticeContent(message.content, notice.text), reasonBlock(reason)] }
          : message,
      ),
    }
  })

  ctx.effect(
    () => () => {
      answered.clear()
    },
    'cancel-reason: notice memory',
  )
}

/**
 * Read the human-kill reason out of one canonical tool value.
 * Shell tools (bash and pwsh, foreground and persistent) all report it as the
 * string `stopped` on a foreground output, so no tool name is hardcoded.
 * @param result - the settled tool execution result.
 * @returns the recorded stop reason, or undefined for any other outcome.
 */
function stoppedReason(result) {
  const value = result.value
  if (value === null || typeof value !== 'object') return undefined
  const stopped = value.stopped
  return typeof stopped === 'string' ? stopped : undefined
}

/** Concatenated text blocks of one message or content array. */
function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    text += block.text + '\n'
  }
  return text
}

/**
 * Find a background-job completion notice for a human kill among step messages.
 * @param messages - the messages the step is about to enter with.
 * @param answered - notices already answered in this plugin's lifetime.
 * @returns the notice identity and the command it names, or undefined.
 */
function findStoppedNotice(messages, answered) {
  if (!Array.isArray(messages)) return undefined
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (typeof message.id !== 'string' || answered.has(message.id)) continue
    const source = message.source
    if (source === undefined || source.kind !== 'tool-jobs') continue
    const notice = readStoppedNotice(textOfContent(message.content))
    if (notice === undefined) continue
    return { id: message.id, detail: notice.detail, text: notice.text }
  }
  return undefined
}

/**
 * Read one completion notice that reports a human-stopped command.
 * The notice reads `background job <id> (<kind>: <command>) finished [status: …]`;
 * the command is re-rendered as a fenced block so bash punctuation (`$(…)`,
 * `$i`) never reaches a Markdown parser as math delimiters.
 * @param text - the notice text.
 * @returns the question detail and the rewritten notice, or undefined for any other notice.
 */
function readStoppedNotice(rawText) {
  const text = rawText.trimEnd()
  const match = /^background job (\S+) \((.*)\) finished \[status: ([^\]]*)\]/s.exec(text)
  if (match === null) return undefined
  if (!match[3].includes(USER_KILL_REASON)) return undefined
  const separator = match[2].indexOf(': ')
  if (separator < 0) return undefined
  const kind = match[2].slice(0, separator).trim()
  if (!SHELL_JOB_KINDS.has(kind)) return undefined
  const command = match[2].slice(separator + 2)
  const tail = text.slice(match.index + match[0].length)
  const rewritten = `background job ${match[1]} (\n${codeBlock(command, kind)}\n) finished [status: ${match[3]}]${tail}`
  return { detail: codeBlock(command, kind), text: rewritten }
}

/**
 * Render the call's command as a fenced code block for the question detail.
 * @param args - the call's parsed arguments.
 * @param language - the tool name, used as the fence language when it is safe.
 * @returns the fenced command, or undefined when the call named none.
 */
function commandCode(args, language) {
  if (args === null || typeof args !== 'object') return undefined
  const command = args.command
  if (typeof command !== 'string' || command.trim() === '') return undefined
  return codeBlock(command, language)
}

/**
 * Render one command as a Markdown fenced block whose fence outruns any backtick
 * run inside the command, so the block can never close early.
 * @param command - the raw command text.
 * @param language - optional fence language tag.
 * @returns the fenced block.
 */
function codeBlock(command, language) {
  const body = command.trim().slice(0, MAX_COMMAND)
  const longest = (body.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const tag = typeof language === 'string' && /^[\w+-]+$/.test(language) ? language : ''
  return fence + tag + '\n' + body + '\n' + fence
}

/**
 * Replace the one text block a rewritten notice lives in, keeping any siblings.
 * @param content - the notice message content.
 * @param text - the rewritten notice text.
 * @returns the new content blocks.
 */
function noticeContent(content, text) {
  if (!Array.isArray(content)) return [{ type: 'text', text }]
  let replaced = false
  const blocks = content.map((block) => {
    if (replaced || block === null || typeof block !== 'object') return block
    if (block.type !== 'text' || typeof block.text !== 'string') return block
    replaced = true
    return { ...block, text }
  })
  return replaced ? blocks : [...blocks, { type: 'text', text }]
}

/** The one content block every enriched context carries. */
function reasonBlock(reason) {
  return { type: 'text', text: '\n[用户取消理由] ' + reason }
}

/**
 * Ask the human why the command was stopped.
 * Every failure path — no answerer, a delegated child agent, an aborted turn, a
 * dismissed card — returns undefined so the stopped context commits unchanged.
 * @param ctx - plugin context carrying the user-questions service.
 * @param request - owner agent, wait-abort signal, and the command detail.
 * @returns the trimmed reason, or undefined when nobody supplied one.
 */
async function askReason(ctx, request) {
  const { agent, signal, detail } = request
  if (agent === undefined) return undefined
  if (signal.aborted) return undefined
  const controller = new AbortController()
  const forward = () => controller.abort(signal.reason)
  signal.addEventListener('abort', forward, { once: true })
  try {
    const answer = await ctx.userQuestions.ask({
      questions: [
        {
          id: 'cancel-reason',
          header: HEADER,
          question: QUESTION,
          ...(detail === undefined ? {} : { detail }),
        },
      ],
      agent,
      signal: controller.signal,
    })
    const answers = answer === undefined ? undefined : answer.answers
    if (!Array.isArray(answers)) return undefined
    const item = answers.find((entry) => entry !== null && entry.id === 'cancel-reason')
    const custom = item === undefined || typeof item.custom !== 'string' ? '' : item.custom.trim()
    if (custom === '') return undefined
    return custom.length > MAX_REASON ? custom.slice(0, MAX_REASON - 1) + '…' : custom
  } catch (error) {
    // The question had no answerer, the caller is a delegated child, the turn was
    // aborted, or the card was dismissed: the plain context is honest.
    return undefined
  } finally {
    signal.removeEventListener('abort', forward)
  }
}
