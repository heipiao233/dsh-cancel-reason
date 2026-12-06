/**
 * Logic harness for the Host half: no Harness runtime, no browser. It loads
 * `index.js` directly, mounts it against a stub Cordis context, and drives the
 * `tools/post-execute` waterfall with hand-built executions and results.
 *
 * Run with: node test/logic.mjs
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const plugin = await import(pathToFileURL(join(here, '..', 'index.js')).href)

// ------------------------------------------------------------------- harness

/**
 * Mount the plugin once against a stub context.
 * @param ask - optional stub for `ctx.userQuestions.ask`; every request is recorded.
 */
function mount(ask) {
  const listeners = new Map()
  const asks = []
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    effect(callback) {
      callback()
    },
    userQuestions: {
      async ask(request) {
        asks.push(request)
        if (ask === undefined) return { answers: [] }
        return ask(request)
      },
    },
  }
  plugin.apply(ctx)
  const handler = listeners.get('tools/post-execute')
  const preStep = listeners.get('agent/pre-step')
  assert.equal(typeof handler, 'function', 'the plugin registers tools/post-execute')
  assert.equal(typeof preStep, 'function', 'the plugin registers agent/pre-step')
  return { asks, handler, preStep }
}

/** One `tool-jobs` completion notice message as the inbox delivers it. */
function noticeMessage({
  id = 'notice-1',
  status = 'killed, signal: SIGTERM; cancelled by the user',
  command = 'npm test -- --watch',
  kind = 'bash',
} = {}) {
  return {
    role: 'user',
    id,
    source: { kind: 'tool-jobs', form: 'notice', summary: kind + ' ' + command },
    content: [
      {
        type: 'text',
        text: `background job ${kind}-9 (${kind}: ${command}) finished [status: ${status}]. Read its output with job_output.`,
      },
    ],
  }
}

/** The rest of a step: one unrelated message plus the runtime context. */
function sideMessages() {
  return [{ role: 'user', id: 'runtime-context', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] }]
}

/** Dispatch one pre-step with a plain enter decision. */
function preStepDecision(notice) {
  return { kind: 'enter', messages: [notice, ...sideMessages()], startsRequestSeries: true }
}

/** One successful shell result carrying a canonical value and content. */
function shellResult({ stopped, content, value } = {}) {
  return {
    isError: false,
    value:
      value === undefined
        ? { kind: 'foreground', exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: false, ...(stopped === undefined ? {} : { stopped }) }
        : value,
    content: content ?? [{ type: 'text', text: 'tick 1\n[stopped: cancelled by the user]\n[killed by signal: SIGTERM]' }],
  }
}

/** One execution object shaped like the registry's. */
function exec({ command = 'npm test -- --watch', agent = { id: 'agent-1' }, parent, signal } = {}) {
  return {
    name: 'bash',
    arguments: { command },
    ...(agent === undefined ? {} : { agent }),
    ...(parent === undefined ? {} : { parent }),
    signal: signal ?? new AbortController().signal,
  }
}

/** The downstream decision a plain `next()` returns. */
const ACCEPT = { kind: 'accept' }

const answer = (custom) => async () => ({ answers: [{ id: 'cancel-reason', selected: [], custom }] })

/** The fenced block the plugin renders a command with. */
const fenced = (command, language = 'bash') => '```' + language + '\n' + command + '\n```'

// --------------------------------------------------------------------- tests

{
  // A result nobody stopped never asks.
  const { asks, handler } = mount(answer('不该被问到'))
  let downstream = 0
  const decision = await handler(
    exec(),
    shellResult({ stopped: 'timed out during preparation' }),
    async () => {
      downstream += 1
      return ACCEPT
    },
  )
  assert.equal(downstream, 1, 'next() ran')
  assert.equal(asks.length, 0, 'no question for a timeout')
  assert.equal(decision, ACCEPT)
  console.log('ok: non-human stop reasons never ask')
}

{
  // A human-stopped command asks and folds the answer into the tool result.
  const { asks, handler } = mount(answer('这条命令我已经跑过了'))
  const result = shellResult({ stopped: 'cancelled by the user' })
  const execution = exec()
  const decision = await handler(execution, result, async () => ACCEPT)

  assert.equal(asks.length, 1, 'one question asked')
  const request = asks[0]
  assert.equal(request.agent, execution.agent, 'asked on behalf of the exact agent')
  assert.equal(request.questions.length, 1)
  const question = request.questions[0]
  assert.equal(question.id, 'cancel-reason')
  assert.equal(question.header, '取消理由')
  assert.equal(question.question, '为什么停止这条命令？')
  assert.equal(question.detail, fenced('npm test -- --watch'), 'the question shows the command as a code block')
  assert.ok(request.signal instanceof AbortSignal, 'the wait is abortable')

  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content.length, 2, 'the reason is appended as its own block')
  assert.deepEqual(decision.content[0], result.content[0], 'the original output is preserved')
  assert.equal(decision.content[1].type, 'text')
  assert.match(decision.content[1].text, /\[用户取消理由\] 这条命令我已经跑过了/)
  console.log('ok: human stop → question → reason appended to the tool result')
}

{
  // A dismissed card, an empty answer, or an asking failure all leave the result alone.
  const cases = [
    ['dismissed card', answer('   ')],
    ['skipped question', async () => ({ answers: [] })],
    [
      'no answerer',
      async () => {
        throw new Error('NO_PROVIDER')
      },
    ],
    [
      'delegated child',
      async () => {
        throw new Error('DELEGATED_CALLER')
      },
    ],
  ]
  for (const [label, ask] of cases) {
    const { asks, handler } = mount(ask)
    const decision = await handler(exec(), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
    assert.equal(asks.length, 1, `${label}: still asked`)
    assert.equal(decision, ACCEPT, `${label}: the plain decision stands`)
  }
  console.log('ok: skip, dismiss, and asking failures commit the plain result')
}

{
  // A downstream replacement is respected: the reason appends to its content.
  const { handler } = mount(answer('原因'))
  const downstreamContent = [{ type: 'text', text: 'replaced by another listener' }]
  const decision = await handler(exec(), shellResult({ stopped: 'cancelled by the user' }), async () => ({
    kind: 'accept',
    content: downstreamContent,
  }))
  assert.equal(decision.content.length, 2)
  assert.deepEqual(decision.content[0], downstreamContent[0], 'their replacement is kept')
  console.log('ok: a downstream content replacement is extended, never overwritten')
}

{
  // A downstream block, or a canonical-value replacement, is returned untouched.
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'nope' }] }
  const blockRun = mount(answer('原因'))
  const blockedDecision = await blockRun.handler(exec(), shellResult({ stopped: 'cancelled by the user' }), async () => blocked)
  assert.equal(blockedDecision, blocked)
  assert.equal(blockRun.asks.length, 0, 'a blocked result is not asked about')

  const valued = { kind: 'accept', value: { replaced: true } }
  const valueRun = mount(answer('原因'))
  const valuedDecision = await valueRun.handler(exec(), shellResult({ stopped: 'cancelled by the user' }), async () => valued)
  assert.equal(valuedDecision, valued)
  assert.equal(valueRun.asks.length, 0, 'a canonical-value replacement is not asked about')
  console.log('ok: blocked and value-replacing decisions stay untouched')
}

{
  // Shapes that cannot answer a human: a nested dispatch, or no agent at all.
  const nested = mount(answer('原因'))
  await nested.handler(exec({ parent: 'token' }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  assert.equal(nested.asks.length, 0, 'a nested dispatch never asks')

  const anonymous = mount(answer('原因'))
  const bare = { name: 'bash', arguments: { command: 'npm test' }, signal: new AbortController().signal }
  await anonymous.handler(bare, shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  assert.equal(anonymous.asks.length, 0, 'an execution with no agent never asks')
  console.log('ok: nested dispatches and agent-less executions never ask')
}

{
  // A turn cancel aborts the wait and commits the plain result.
  const controller = new AbortController()
  let observed = false
  const run = mount(
    (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          observed = true
          reject(new Error('ASK_ABORTED'))
        })
      }),
  )
  const pending = run.handler(exec({ signal: controller.signal }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  // Let the waterfall reach the question before the turn cancel lands.
  while (run.asks.length === 0) await Promise.resolve()
  controller.abort(new Error('user cancelled the turn'))
  assert.equal(await pending, ACCEPT, 'the wait ends with the plain decision')
  assert.equal(observed, true, 'the question observed the turn abort')
  console.log('ok: cancelling the turn ends the wait')
}

{
  // An already-aborted execution never asks.
  const controller = new AbortController()
  controller.abort()
  const { asks, handler } = mount(answer('原因'))
  await handler(exec({ signal: controller.signal }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  assert.equal(asks.length, 0)
  console.log('ok: an aborted execution never asks')
}

{
  // A call that names no command still asks, without a detail line.
  const { asks, handler } = mount(answer('原因'))
  const noCommand = { name: 'bash', arguments: {}, agent: { id: 'agent-1' }, signal: new AbortController().signal }
  await handler(noCommand, shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  assert.equal('detail' in asks[0].questions[0], false)
  console.log('ok: a call without a command asks without a detail line')
}

{
  // A very long reason is bounded before it reaches the model.
  const long = 'x'.repeat(6000)
  const { handler } = mount(answer(long))
  const decision = await handler(exec(), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  const text = decision.content[1].text
  assert.ok(text.length < 4100, 'the reason is bounded')
  assert.match(text, /…$/)
  console.log('ok: an oversized reason is truncated')
}

{
  // A killed background job asks while its notice waits, and the reason joins
  // that durable message instead of becoming a prompt of its own.
  const { asks, preStep } = mount(answer('后台任务不需要了'))
  const notice = noticeMessage()
  const payload = { agent: { id: 'agent-1' }, messages: [notice], turn: 1, step: 1, signal: new AbortController().signal }
  const decision = await preStep(payload, async () => preStepDecision(notice))

  assert.equal(asks.length, 1, 'one question asked')
  assert.equal(asks[0].questions[0].detail, fenced('npm test -- --watch'), 'the notice command is a code block too')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.startsRequestSeries, true, 'other decision fields survive')
  assert.equal(decision.messages.length, 2, 'no message added or removed')
  const enriched = decision.messages[0]
  assert.equal(enriched.id, notice.id, 'the notice keeps its identity')
  assert.deepEqual(enriched.source, notice.source, 'the notice keeps its source')
  assert.equal(enriched.content.length, 2, 'the reason is appended to the notice content')
  assert.equal(
    enriched.content[0].text,
    'background job bash-9 (\n' +
      fenced('npm test -- --watch') +
      '\n) finished [status: killed, signal: SIGTERM; cancelled by the user]. Read its output with job_output.',
    'the notice keeps its wording, with the command fenced',
  )
  assert.match(enriched.content[1].text, /\[用户取消理由\] 后台任务不需要了/)
  assert.deepEqual(decision.messages[1], sideMessages()[0], 'the other messages are untouched')
  console.log('ok: killed background job → question → reason appended to its notice')
}

{
  // A notice that is not a human kill, or a step that never enters, asks nothing.
  for (const [label, notice] of [
    ['model kill', noticeMessage({ status: 'killed, signal: SIGTERM; model request' })],
    ['completion', noticeMessage({ status: 'completed, exit code: 0' })],
    ['killed subagent job', noticeMessage({ kind: 'subagent', command: 'worker-1' })],
  ]) {
    const { asks, preStep } = mount(answer('原因'))
    const payload = { agent: { id: 'agent-1' }, messages: [notice], turn: 1, step: 1, signal: new AbortController().signal }
    const decision = await preStep(payload, async () => preStepDecision(notice))
    assert.equal(asks.length, 0, `${label}: no question`)
    assert.equal(decision.messages[0], notice, `${label}: untouched`)
  }

  const rejected = { kind: 'reject', reason: 'blocked' }
  const run = mount(answer('原因'))
  const notice = noticeMessage()
  const payload = { agent: { id: 'agent-1' }, messages: [notice], turn: 1, step: 1, signal: new AbortController().signal }
  assert.equal(await run.preStep(payload, async () => rejected), rejected)
  assert.equal(run.asks.length, 0, 'a rejected step never asks')
  console.log('ok: non-human notices and rejected steps never ask')
}

{
  // One notice is answered once, even if the step is proposed again.
  const { asks, preStep } = mount(answer('只说一次'))
  const notice = noticeMessage()
  const payload = { agent: { id: 'agent-1' }, messages: [notice], turn: 1, step: 1, signal: new AbortController().signal }
  await preStep(payload, async () => preStepDecision(notice))
  const second = await preStep(payload, async () => preStepDecision(notice))
  assert.equal(asks.length, 1, 'the same notice is asked about once')
  assert.equal(second.messages[0], notice, 'the retry keeps the plain notice')
  console.log('ok: a retried step never asks twice for one notice')
}

{
  // Cancelling the turn during the notice question commits the plain step.
  const controller = new AbortController()
  const run = mount(
    (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('ASK_ABORTED')))
      }),
  )
  const notice = noticeMessage()
  const payload = { agent: { id: 'agent-1' }, messages: [notice], turn: 1, step: 1, signal: controller.signal }
  const pending = run.preStep(payload, async () => preStepDecision(notice))
  while (run.asks.length === 0) await Promise.resolve()
  controller.abort(new Error('stop'))
  const decision = await pending
  assert.equal(decision.messages[0], notice, 'the notice commits unchanged')
  console.log('ok: cancelling the turn ends the notice question')
}

{
  // Shell punctuation stays inside the fence, and a command full of backticks
  // gets a longer fence so the block can never close early.
  const dollar = mount(answer('原因'))
  const shellCommand = 'for i in $(seq 1 3); do printf %s "$i"; sleep 1; done'
  await dollar.handler(exec({ command: shellCommand }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  const detail = dollar.asks[0].questions[0].detail
  assert.equal(detail, '```bash\n' + shellCommand + '\n```', 'the $ sequences are fenced, not math')
  assert.equal(detail.split('\n').length, 3, 'a one-line command stays a one-line block')

  const ticks = mount(answer('原因'))
  const backticked = 'echo ```awk``` "`x`"'
  await ticks.handler(exec({ command: backticked }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  const fence = ticks.asks[0].questions[0].detail
  assert.match(fence, /^`{4}bash\n/, 'the fence outruns the longest backtick run')
  assert.match(fence, /\n`{4}$/)

  const pwsh = mount(answer('原因'))
  await pwsh.handler(exec({ command: 'Get-ChildItem $env:TEMP' }), shellResult({ stopped: 'cancelled by the user' }), async () => ACCEPT)
  assert.equal(pwsh.asks[0].questions[0].detail, fenced('Get-ChildItem $env:TEMP'), 'the fence language follows the tool')
  console.log('ok: command blocks survive shell punctuation and backticks')
}

console.log('\nall host-half checks passed')
