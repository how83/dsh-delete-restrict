import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, explainDisplayReason, fallbackDisplayReason, parseExplanation } from '../src/index.mjs'

test('解析模型返回的严格 JSON', () => {
	assert.deepEqual(parseExplanation('{"zh":"将删除 /tmp/x 及其内容，无法恢复。","en":"Permanently deletes /tmp/x and its contents."}'), {
		zh: '将删除 /tmp/x 及其内容，无法恢复。',
		en: 'Permanently deletes /tmp/x and its contents.',
	})
})

test('解析被代码块包裹的 JSON', () => {
	const result = parseExplanation('```json\n{"zh":"会删除 a 目录","en":"Deletes directory a"}\n```')
	assert.deepEqual(result, { zh: '会删除 a 目录', en: 'Deletes directory a' })
})

test('缺一种语言时用另一种补齐', () => {
	assert.deepEqual(parseExplanation('{"zh":"会删除文件"}'), { zh: '会删除文件', en: '会删除文件' })
})

test('非 JSON 文本原样保留为说明', () => {
	assert.deepEqual(parseExplanation('这会删除 /tmp/x，无法恢复。'), {
		zh: '这会删除 /tmp/x，无法恢复。',
		en: '这会删除 /tmp/x，无法恢复。',
	})
})

test('空输出返回 null', () => {
	assert.equal(parseExplanation(''), null)
	assert.equal(parseExplanation('   '), null)
	assert.equal(parseExplanation(null), null)
})

test('静态说明含两种语言', () => {
	const fallback = fallbackDisplayReason('rm｜rm -rf /tmp/x')
	assert.ok(fallback.en.includes('Delete'))
	assert.ok(fallback.zh.includes('删除'))
})

function makeCtx(explanationText, finished = true, options = {}) {
	let handler
	const ctx = {
		permissionPresets: { current: () => options.preset ?? 'delete-restricted' },
		llm: {
			async *stream(streamOptions) {
				if (options.throwInStream === true) {
					yield { type: 'text-delta', index: 0, text: 'partial' }
					throw new Error('network down')
				}
				assert.equal(streamOptions.provider, 'p')
				assert.equal(streamOptions.model, 'm')
				assert.ok(streamOptions.system.includes('删除'))
				yield { type: 'text-delta', index: 0, text: explanationText }
				if (finished) yield { type: 'finish', reason: { kind: 'stop' } }
			},
		},
		on(event, fn) {
			assert.equal(event, 'tools/pre-execute')
			handler = fn
		},
	}
	apply(ctx)
	return handler
}

function makeExec(command, session = { id: 's1', header: { cwd: '/tmp' }, events: [], requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }) {
	return {
		name: 'bash',
		arguments: { command },
		agent: { session },
		signal: new AbortController().signal,
	}
}

test('删除时先让模型说明后果，再交给用户确认', async () => {
	const handler = makeCtx('{"zh":"会永久删除 /tmp/x 目录。","en":"Permanently deletes /tmp/x."}')
	const decision = await handler(makeExec('rm -rf /tmp/x'), () => Promise.resolve({ kind: 'allow' }))
	assert.equal(decision.kind, 'ask')
	assert.ok(decision.reason.includes('删除限制'))
	assert.equal(decision.displayReason.zh, '删除前确认：会永久删除 /tmp/x 目录。')
	assert.equal(decision.displayReason.en, 'Delete confirmation: Permanently deletes /tmp/x.')
})

test('模型输出失败时退回静态说明，不阻塞审批', async () => {
	const handler = makeCtx('不会解析', false)
	const decision = await handler(makeExec('rm -rf /tmp/x'), () => Promise.resolve({ kind: 'allow' }))
	assert.equal(decision.kind, 'ask')
	assert.ok(decision.displayReason.zh.includes('删除后通常无法恢复'))
})

test('模型调用抛错时仍返回 ask', async () => {
	const handler = makeCtx('', true, { throwInStream: true })
	const decision = await handler(makeExec('rm -rf /tmp/x'), () => Promise.resolve({ kind: 'allow' }))
	assert.equal(decision.kind, 'ask')
	assert.ok(decision.displayReason.zh.includes('删除后通常无法恢复'))
})

test('非删除命令直接交给后续处理', async () => {
	const handler = makeCtx('{"zh":"x"}')
	let called = false
	const decision = await handler(makeExec('ls -la'), () => {
		called = true
		return Promise.resolve({ kind: 'allow' })
	})
	assert.equal(called, true)
	assert.equal(decision.kind, 'allow')
})

test('非删除限制预设直接放行', async () => {
	const handler = makeCtx('{"zh":"x"}', true, { preset: 'danger-full-access' })
	let called = false
	await handler(makeExec('rm -rf /tmp/x'), () => {
		called = true
		return Promise.resolve({ kind: 'allow' })
	})
	assert.equal(called, true)
})
