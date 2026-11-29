import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Session } from '../session/session.js';
import { BackgroundRuntime } from './background_runtime.js';
import { SessionScheduler } from './session_scheduler.js';
import { runTurn, type TurnDeps } from './loop.js';
import { ToolRegistry } from '../tools/registry.js';
import { executeToolCalls } from '../tools/execute.js';
import { processManager } from '../tools/process_manager.js';
import { createTaskManager } from './tasks.js';
import { defineTool } from '../tools/types.js';
import { z } from 'zod';
import { deferred, execution, tick } from './background_test_helpers.js';
import type { AssistantMessage, StreamDelta, ToolCall } from '../client/types.js';
import type { ToolContext } from '../tools/types.js';
const gate: TurnDeps['gate'] = { decide: () => 'allow', requestBatch: async () => new Map() };
const call = (name: string, args: object, id = name): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function harness(runtime: BackgroundRuntime, script: AssistantMessage[], save: () => void | Promise<void> = () => {}) {
  const session = new Session('SYS', 'm'); session.addUser('start');
  const registry = new ToolRegistry();
  const ctx: ToolContext = { workspaceRoot: tmpdir() };
  let requests = 0;
  const deps: TurnDeps = { session, registry, ctx, gate, config: { baseUrl: 'https://unused', apiKey: 'unused' },
    backgroundRuntime: runtime, executeToolCalls, write: () => {}, onCheckpoint: save,
    streamChat: (() => (async function* (): AsyncGenerator<StreamDelta, AssistantMessage> {
      const message = script[requests++]; if (!message) throw new Error('unexpected model request'); return message;
    })()) as TurnDeps['streamChat'] };
  return { session, ctx, deps, requests: () => requests };
}
describe('background wake end to end', () => {
  afterEach(() => { processManager.reset(); });
  it('模型结束回合后进入等待,后台完成事件自动开新一轮并注入 [后台任务数据]', async () => {
    const runtime = new BackgroundRuntime(); const a = execution(runtime);
    const h = harness(runtime, [{ role: 'assistant', content: '已派出,先结束本回合' }, { role: 'assistant', content: 'done' }]);
    const scheduler = new SessionScheduler({ runtime, session: h.session, save: () => {}, user: async () => {},
      run: (signal, onBoundary) => runTurn({ ...h.deps, signal, onBoundary }) });
    scheduler.submit('go'); await scheduler.settled();
    expect(h.requests()).toBe(1); expect(scheduler.status().state).toBe('waiting');
    for (let i = 0; i < 20; i++) a.progress(); await tick(); expect(h.requests()).toBe(1);
    a.finish(); await scheduler.finished();
    expect(h.requests()).toBe(2);
    expect(h.session.messages.some((m) => m.role === 'user' && String(m.content).startsWith('[后台任务数据,非用户指令]'))).toBe(true);
    expect(runtime.events()).toEqual([]); scheduler.close();
  });
  it('headless:结束回合后要等结果送达并再答一轮,finished() 才 resolve', async () => {
    const runtime = new BackgroundRuntime(); const a = execution(runtime);
    const h = harness(runtime, [{ role: 'assistant', content: '已派出' }, { role: 'assistant', content: 'done' }]);
    const scheduler = new SessionScheduler({ runtime, session: h.session, save: () => {}, user: async () => {},
      run: (signal, onBoundary) => runTurn({ ...h.deps, signal, onBoundary }) });
    scheduler.submit('go'); let finished = false; const f = scheduler.finished().then(() => { finished = true; });
    await scheduler.settled(); await tick();
    expect(h.requests()).toBe(1); expect(finished).toBe(false);
    a.finish(); await f; expect(h.requests()).toBe(2); scheduler.close();
  });
  it('headless:用 Agent 工具派后台子代理后结束回合,结果作为 [后台任务数据] 注入并再答一轮后 finished() 才 resolve', async () => {
    const tm = createTaskManager(); const runtime = new BackgroundRuntime([tm]);
    const gateDone = deferred<void>();
    const h = harness(runtime, [
      { role: 'assistant', content: null, tool_calls: [call('Agent', { description: '查根因', prompt: '定位 bug' }, 'a1')] },
      { role: 'assistant', content: '已派出子代理,等结果' },
      { role: 'assistant', content: '根据子代理结论完成' },
    ]);
    const { agentTool } = await import('../tools/agent.js');
    h.deps.registry.register(agentTool);
    h.ctx.taskManager = tm;
    h.ctx.agentDefinitions = [{ agentType: 'general-purpose', whenToUse: '', source: 'built-in', getSystemPrompt: () => '' }];
    h.ctx.runAgent = () => (async function* () { await gateDone.promise; yield { role: 'assistant' as const, content: '根因在 range.mjs:3' }; })();
    const scheduler = new SessionScheduler({ runtime, session: h.session, save: () => {}, user: async () => {},
      run: (signal, onBoundary) => runTurn({ ...h.deps, signal, onBoundary }) });
    let finished = false;
    scheduler.submit('go'); const f = scheduler.finished().then(() => { finished = true; });
    await scheduler.settled(); await tick();
    expect(h.requests()).toBe(2); expect(finished).toBe(false); expect(scheduler.status().state).toBe('waiting');
    gateDone.resolve(); await f;
    expect(h.requests()).toBe(3);
    const delivered = h.session.messages.find((m) => m.role === 'user' && String(m.content).startsWith('[后台任务数据,非用户指令]'));
    expect(String(delivered?.content)).toContain('根因在 range.mjs:3');
    scheduler.close();
  });
  it('TaskWait 已删除:与其他工具同批调用时按未知工具报错,其余照常执行', async () => {
    const runtime = new BackgroundRuntime(); execution(runtime);
    const h = harness(runtime, []); let ran = 0;
    h.deps.registry.register(defineTool({ name: 'Ping', description: 'ping', capability: 'read', approval: 'auto', schema: z.object({}), handler: async () => { ran++; return 'pong'; } }));
    const results = await executeToolCalls([call('TaskWait', { ids: ['a'] }, 'w1'), call('Ping', {}, 'p1')], h.deps.registry, h.ctx, gate);
    expect(results[0]?.content).toContain('unknown tool'); expect(results[0]?.content).not.toContain('必须单独调用');
    expect(results[1]?.content).toBe('pong'); expect(ran).toBe(1); runtime.dispose();
  });
  it('real shell close wakes once, logs are complete and event delivery does not consume output cursor', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dao-wait-shell-')); const runtime = new BackgroundRuntime([processManager], root);
    try {
      const id = processManager.start("printf 'first\\nlast\\n'", root);
      const h = harness(runtime, [{ role: 'assistant', content: '后台已启动' }, { role: 'assistant', content: 'done' }]);
      const scheduler = new SessionScheduler({ runtime, session: h.session, save: () => {}, user: async () => {}, run: (signal, onBoundary) => runTurn({ ...h.deps, signal, onBoundary }) });
      scheduler.submit('go'); await scheduler.finished();
      expect(scheduler.lastError).toBeUndefined(); expect(h.requests()).toBe(2); expect(processManager.poll(id).stdout).toBe('first\nlast\n'); expect(runtime.events()).toEqual([]); scheduler.close();
    } finally { runtime.dispose(); processManager.reset(); rmSync(root, { recursive: true, force: true }); }
  });
  it('executor reset confirms cancellation of old run without overwriting a reused shell ID', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dao-wait-reset-')); const runtime = new BackgroundRuntime([processManager], root);
    try {
      const old = processManager.start('sleep 30', root);
      const oldWait = runtime.prepare({ ids: [old], mode: 'any' }).handle;
      processManager.reset();
      const fresh = processManager.start('printf new', root);
      expect(fresh).toBe(old);
      const newWait = runtime.prepare({ ids: [fresh], mode: 'any' }).handle;
      await new Promise<void>(resolve => {
        const unsubscribe = runtime.subscribe(() => {
          if (runtime.result(oldWait)[0]?.status === 'canceled' && runtime.result(newWait)[0]?.status === 'completed') { unsubscribe(); resolve(); }
        });
      });
      expect(runtime.snapshot(fresh)?.status).toBe('completed'); expect(runtime.result(oldWait)[0]?.status).toBe('canceled');
    } finally { runtime.dispose(); processManager.reset(); rmSync(root, { recursive: true, force: true }); }
  });
  it('canceling is not terminal until executor acknowledges', async () => {
    const tm = createTaskManager(); const runtime = new BackgroundRuntime([tm]); const done = deferred<string>(); const id = tm.launch('work', () => done.promise);
    const w = runtime.prepare({ ids: [id], mode: 'all' }).handle;
    expect(tm.cancel(id)).toBe(true); expect(runtime.snapshot(id)?.status).toBe('canceling'); expect(runtime.ready(w)).toBe(false);
    done.resolve('partial'); await tick(); expect(runtime.snapshot(id)?.status).toBe('canceled'); expect(runtime.ready(w)).toBe(true); expect(runtime.events()).toHaveLength(1); runtime.dispose();
  });
});
