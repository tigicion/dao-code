import { describe, it, expect, vi } from 'vitest';
import { Session } from '../session/session.js';
import { BackgroundRuntime } from './background_runtime.js';
import { SessionScheduler, type SchedulerDeps } from './session_scheduler.js';
import { deferred, execution, tick } from './background_test_helpers.js';
function setup(run: SchedulerDeps['run'], save: SchedulerDeps['save'] = () => {}) {
  const runtime = new BackgroundRuntime(); const session = new Session('SYS', 'model');
  const user = vi.fn(async (text: Parameters<SchedulerDeps['user']>[0]) => { session.addUser(text); });
  const scheduler = new SessionScheduler({ runtime, session, user, run, save });
  return { runtime, session, user, scheduler };
}
describe('SessionScheduler', () => {
  it('close resolves existing waiters after the active run settles', async () => {
    const done = deferred<void>();
    const { scheduler } = setup(async () => { await done.promise; return { kind: 'completed' }; });
    scheduler.submit('start'); await tick(); const settled = scheduler.settled(); const finished = scheduler.finished();
    scheduler.close(); done.resolve(); await Promise.all([settled, finished]); expect(scheduler.status().state).toBe('closed');
  });
  it('implicit wait saves before activation and save failure pauses without a leaked handle', async () => {
    const runtime = new BackgroundRuntime(); execution(runtime); const session = new Session('', 'm');
    const scheduler = new SessionScheduler({ runtime, session, user: async () => {}, run: async () => ({ kind: 'completed' }), save: () => { if (runtime.checkpoint().state === 'waiting') throw new Error('disk full'); } });
    scheduler.submit('start'); await scheduler.finished();
    expect(scheduler.status().state).toBe('paused'); expect(runtime.checkpoint().state).toBe('paused'); expect(runtime.activeWaits).toBe(0); scheduler.close();
  });
  it('turn ends with running work: waits, progress never calls the model, completion wakes once and delivers without user hook', async () => {
    const run = vi.fn<SchedulerDeps['run']>(); const { runtime, session, scheduler, user } = setup(run);
    const a = execution(runtime);
    run.mockResolvedValue({ kind: 'completed' });
    scheduler.submit('start'); await scheduler.settled();
    expect(scheduler.status().state).toBe('waiting');
    for (let i = 0; i < 100; i++) a.progress(); await tick();
    expect(run).toHaveBeenCalledTimes(1);
    a.finish(); await scheduler.finished();
    expect(run).toHaveBeenCalledTimes(2); expect(user).toHaveBeenCalledTimes(1);
    expect(session.messages.filter(m => String(m.content).includes('[后台任务数据'))).toHaveLength(1);
    expect(runtime.events()).toEqual([]); scheduler.close();
  });
  it('Esc retains events but prevents auto-resume until user input', async () => {
    const run = vi.fn<SchedulerDeps['run']>(); const { runtime, scheduler } = setup(run); const a = execution(runtime);
    run.mockResolvedValue({ kind: 'completed' });
    scheduler.submit('start'); await scheduler.settled(); scheduler.pause(); a.finish(); await tick();
    expect(scheduler.status().state).toBe('paused'); expect(run).toHaveBeenCalledTimes(1); expect(runtime.events()).toHaveLength(1);
    scheduler.submit('continue'); await scheduler.finished(); expect(run).toHaveBeenCalledTimes(2); expect(runtime.events()).toHaveLength(0);
    scheduler.close();
  });
  it('user input releases wait immediately, and late results never start concurrent model turns', async () => {
    const run = vi.fn<SchedulerDeps['run']>(); const { runtime, scheduler, user } = setup(run); const a = execution(runtime);
    const gate = deferred<void>(); let boundary!: () => Promise<boolean>;
    run.mockImplementationOnce(async () => ({ kind: 'completed' }))
      .mockImplementationOnce(async (_signal, cb) => { boundary = cb; await gate.promise; return { kind: 'completed' }; })
      .mockResolvedValue({ kind: 'completed' });
    scheduler.submit('start'); await scheduler.settled(); scheduler.submit('change plan'); await tick();
    expect(runtime.activeWaits).toBe(0); expect(run).toHaveBeenCalledTimes(2);
    a.finish(); scheduler.submit('more'); await tick(); expect(run).toHaveBeenCalledTimes(2);
    await boundary(); expect(user).toHaveBeenCalledTimes(3); expect(runtime.events()).toHaveLength(0);
    gate.resolve(); await scheduler.finished(); expect(run).toHaveBeenCalledTimes(2); scheduler.close();
  });
  it('failed save pauses, retries same delivery without duplicate append or losing events', async () => {
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' }); let fail = true;
    const { runtime, session, scheduler } = setup(run, () => { if (fail) throw new Error('disk full'); });
    execution(runtime, 'a').finish(); await scheduler.settled();
    expect(run).not.toHaveBeenCalled(); expect(scheduler.status().state).toBe('paused'); expect(runtime.events()).toHaveLength(1);
    execution(runtime, 'b').finish();
    fail = false; scheduler.submit('retry'); await scheduler.finished();
    expect(run).toHaveBeenCalledTimes(1); expect(runtime.events()).toHaveLength(0);
    const messages = session.messages.map(m => m.content);
    expect(messages.filter(m => String(m).includes('a-1 result'))).toHaveLength(1);
    expect(messages.filter(m => String(m).includes('b-1 result'))).toHaveLength(1);
    expect(messages.at(-1)).toBe('retry'); scheduler.close();
  });
  it('生成后台消息失败后仍可重试，并与追加要求一起交给模型', async () => {
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' });
    const { runtime, session, scheduler } = setup(run);
    vi.spyOn(runtime, 'renderResult').mockImplementationOnce(() => { throw new Error('附件写入失败'); });
    execution(runtime, 'a').finish(); await scheduler.settled();
    expect(runtime.events()).toHaveLength(1); expect(run).not.toHaveBeenCalled();
    scheduler.submit('只分析原因'); await scheduler.finished();
    expect(session.messages.slice(-2).map(m => m.content)).toEqual([expect.stringContaining('a-1 result'), '只分析原因']);
    expect(runtime.events()).toHaveLength(0); scheduler.close();
  });
  it('模型刚收尾时已到的结果可以继续工作，不受其他运行中任务阻塞', async () => {
    const gate = deferred<void>();
    const run = vi.fn<SchedulerDeps['run']>().mockImplementationOnce(async () => { await gate.promise; return { kind: 'completed' }; })
      .mockResolvedValue({ kind: 'completed' });
    const { runtime, session, scheduler } = setup(run);
    const a = execution(runtime, 'a'); execution(runtime, 'b');
    scheduler.submit('开始'); await tick();
    a.finish(); gate.resolve(); await scheduler.settled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.messages.at(-1)?.content).toContain('a-1 result');
    expect(scheduler.status().state).toBe('waiting'); scheduler.close();
  });
  it('取消排队输入不打断当前回合,被取消的输入不会进入模型请求', async () => {
    const gate = deferred<void>(); let boundary: ((mode?: 'peek') => Promise<boolean>) | undefined;
    const run = vi.fn<SchedulerDeps['run']>(async (_signal, b) => { boundary = b; await gate.promise; await b(); return { kind: 'completed' }; });
    const { scheduler, user } = setup(run);
    scheduler.submit('start'); await tick();
    scheduler.submit('补充一'); scheduler.submit('补充二');
    expect(scheduler.queuedCount()).toBe(2);
    expect(scheduler.cancelQueued()).toBe(2); expect(scheduler.queuedCount()).toBe(0);
    gate.resolve(); await scheduler.finished();
    expect(boundary).toBeDefined(); expect(run).toHaveBeenCalledTimes(1);
    expect(user.mock.calls.map((c) => c[0])).toEqual(['start']);
    expect(scheduler.status().state).toBe('idle'); scheduler.close();
  });
  it('用户输入解除等待后,下一轮开始前 runtime 已不再报告 waiting', async () => {
    const { runtime, scheduler } = setup(async () => ({ kind: 'completed' })); execution(runtime);
    scheduler.submit('start'); await scheduler.settled();
    expect(runtime.waiting).toBe(true);
    scheduler.submit('再说一句'); expect(runtime.waiting).toBe(false);
    scheduler.close();
  });
  it('常驻服务不让会话等待,一次性运行可以结束;同时有有限任务时只等有限任务', async () => {
    const run = vi.fn<SchedulerDeps['run']>(async () => ({ kind: 'completed' }));
    const { runtime, scheduler } = setup(run);
    runtime.publish({ type: 'started', snapshot: { taskId: 'srv', runId: 'srv-1', kind: 'shell', background: true, service: true, description: 'server', status: 'running' } });
    scheduler.submit('start'); await scheduler.finished();
    expect(scheduler.status().state).toBe('idle'); expect(runtime.waiting).toBe(false);
    expect(scheduler.status().runningTasks).toBe(1);
    const job = execution(runtime, 'build');
    scheduler.submit('build it'); await scheduler.settled();
    expect(scheduler.status().state).toBe('waiting'); expect(scheduler.status().waiting).toEqual({ count: 1 });
    job.finish(); await scheduler.finished();
    expect(run).toHaveBeenCalledTimes(3); expect(scheduler.status().state).toBe('idle');
    scheduler.close();
  });
  it('同一批派出的任务全部成功才唤醒一次;一项先失败立即唤醒;不同批的独立任务立即交付', async () => {
    const run = vi.fn<SchedulerDeps['run']>(async () => ({ kind: 'completed' }));
    const { runtime, session, scheduler } = setup(run);
    const start = (id: string, batch: string) => runtime.publish({ type: 'started', snapshot: { taskId: id, runId: `${id}-1`, kind: 'agent', background: true, description: id, status: 'running', batch } });
    const done = (id: string, status: 'completed' | 'failed' = 'completed') => runtime.publish({ type: status, snapshot: { taskId: id, runId: `${id}-1`, kind: 'agent', background: true, description: id, status, result: `${id} r` } });
    start('a', 'b1'); start('b', 'b1'); start('c', 'b1');
    scheduler.submit('go'); await scheduler.settled();
    expect(scheduler.status().state).toBe('waiting');
    done('a'); await tick(); done('b'); await tick();
    expect(run).toHaveBeenCalledTimes(1); expect(scheduler.status().state).toBe('waiting');
    done('c'); await scheduler.finished();
    expect(run).toHaveBeenCalledTimes(2);
    const data = session.messages.filter((m) => String(m.content).includes('[后台任务数据'));
    expect(data).toHaveLength(1); expect(String(data[0]!.content).match(/"taskId"/g)).toHaveLength(3);
    // 一项先失败:立即唤醒
    start('d', 'b2'); start('e', 'b2');
    scheduler.submit('again'); await scheduler.settled();
    done('d', 'failed'); await scheduler.settled();
    expect(run).toHaveBeenCalledTimes(4);
    done('e'); await scheduler.finished();
    // 不同批:立即交付
    start('f', 'b3'); start('g', 'b4');
    scheduler.submit('indep'); await scheduler.settled();
    const before = run.mock.calls.length;
    done('f'); await scheduler.settled();
    expect(run.mock.calls.length).toBe(before + 1);
    done('g'); await scheduler.finished();
    scheduler.close();
  });
  it('批内结果暂缓时,用户输入照常开回合并带上已到的结果;收尾检查不因暂缓结果续跑', async () => {
    let peeked: boolean | undefined;
    const run = vi.fn<SchedulerDeps['run']>(async (_s, boundary) => { peeked = await boundary('peek'); return { kind: 'completed' }; });
    const { runtime, session, scheduler } = setup(run);
    const start = (id: string) => runtime.publish({ type: 'started', snapshot: { taskId: id, runId: `${id}-1`, kind: 'agent', background: true, description: id, status: 'running', batch: 'b' } });
    start('a'); start('b');
    scheduler.submit('go'); await scheduler.settled();
    runtime.publish({ type: 'completed', snapshot: { taskId: 'a', runId: 'a-1', kind: 'agent', background: true, description: 'a', status: 'completed', result: 'ra' } });
    await tick(); expect(run).toHaveBeenCalledTimes(1);
    expect(peeked).toBe(false);
    scheduler.submit('现在怎样'); await scheduler.settled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.messages.some((m) => String(m.content).includes('ra'))).toBe(true);
    scheduler.close();
  });
  it('submit during interrupted run waits for it to stop, then starts one new run', async () => {
    const gate = deferred<void>(); const run = vi.fn<SchedulerDeps['run']>()
      .mockImplementationOnce(async () => { await gate.promise; return { kind: 'interrupted', reason: 'user' }; })
      .mockResolvedValue({ kind: 'completed' });
    const { scheduler } = setup(run);
    scheduler.submit('start'); await tick(); scheduler.pause(); scheduler.submit('continue');
    expect(run).toHaveBeenCalledTimes(1); gate.resolve(); await scheduler.finished(); expect(run).toHaveBeenCalledTimes(2); scheduler.close();
  });
  it('hook-rejected input does not call model; reset invalidates earlier events', async () => {
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' }); const { runtime, user, scheduler } = setup(run);
    user.mockImplementation(async () => false as never); scheduler.submit('blocked'); await scheduler.finished(); expect(run).not.toHaveBeenCalled();
    const a = execution(runtime); scheduler.reset(); a.finish(); await tick(); expect(run).not.toHaveBeenCalled(); scheduler.close();
  });
  it('headless completion creates implicit wait, ignores manual jobs and retains liveness until result', async () => {
    const runtime = new BackgroundRuntime(); const session = new Session('', 'm'); const a = execution(runtime);
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' });
    const scheduler = new SessionScheduler({ runtime, session, run, save: () => {}, user: async () => {} });
    scheduler.submit('start'); await scheduler.settled(); expect(scheduler.status().state).toBe('waiting');
    let done = false; const finished = scheduler.finished().then(() => { done = true; }); await tick(); expect(done).toBe(false);
    a.finish(); await finished; expect(run).toHaveBeenCalledTimes(2); scheduler.close();
  });
  it('超过 32 个运行中任务时，第 33 个先完成也送达且只送达一次；普通进度不唤醒', async () => {
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' }); const { runtime, session, scheduler } = setup(run);
    const tasks = Array.from({ length: 40 }, (_, i) => execution(runtime, `t${i + 1}`));
    scheduler.submit('start'); await scheduler.settled();
    expect(scheduler.status()).toMatchObject({ state: 'waiting', waiting: { count: 40 } });
    for (const t of tasks) t.progress(); await tick(); expect(run).toHaveBeenCalledTimes(1);
    tasks[32]!.finish(); await scheduler.settled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.messages.filter(m => String(m.content).includes('t33-1 result'))).toHaveLength(1);
    expect(runtime.events()).toEqual([]);
    expect(scheduler.status()).toMatchObject({ state: 'waiting', waiting: { count: 39 } });
    await tick(); expect(run).toHaveBeenCalledTimes(2); scheduler.close();
  });
  it('A 在最后一次回答期间完成、B 仍在跑：A 送达一次，之后继续等 B', async () => {
    const gate = deferred<void>();
    const run = vi.fn<SchedulerDeps['run']>().mockImplementationOnce(async () => { await gate.promise; return { kind: 'completed' }; })
      .mockResolvedValue({ kind: 'completed' });
    const { runtime, session, scheduler } = setup(run);
    const a = execution(runtime, 'a'); const b = execution(runtime, 'b');
    scheduler.submit('开始'); await tick();
    a.finish(); gate.resolve(); await scheduler.settled();
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.messages.filter(m => String(m.content).includes('a-1 result'))).toHaveLength(1);
    expect(scheduler.status()).toMatchObject({ state: 'waiting', waiting: { count: 1 } });
    b.finish(); await scheduler.finished();
    expect(run).toHaveBeenCalledTimes(3);
    expect(session.messages.filter(m => String(m.content).includes('a-1 result'))).toHaveLength(1);
    expect(session.messages.filter(m => String(m.content).includes('b-1 result'))).toHaveLength(1);
    expect(scheduler.status().state).toBe('idle'); scheduler.close();
  });
  it('新会话等待不建等待句柄，持久化的等待记录不含句柄、mode 与目标列表', async () => {
    const saved: ReturnType<BackgroundRuntime['checkpoint']>[] = [];
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' });
    const runtime = new BackgroundRuntime(); const session = new Session('', 'm'); execution(runtime);
    const scheduler = new SessionScheduler({ runtime, session, user: async () => {}, run, save: () => { saved.push(runtime.checkpoint()); } });
    scheduler.submit('start'); await scheduler.settled();
    expect(scheduler.status().state).toBe('waiting'); expect(runtime.activeWaits).toBe(0); expect(runtime.waiting).toBe(true);
    const last = saved.at(-1)!;
    expect(last.state).toBe('waiting'); expect(last.wait).toBeUndefined();
    expect(JSON.stringify(last)).not.toMatch(/"mode"|"targets"/);
    expect(scheduler.status().waiting).toEqual({ count: 1 }); scheduler.close();
  });
  it('等待中任务被重置且没有事件时回到 idle，不会卡在 waiting', async () => {
    const run = vi.fn<SchedulerDeps['run']>().mockResolvedValue({ kind: 'completed' }); const { runtime, scheduler } = setup(run);
    execution(runtime);
    scheduler.submit('start'); await scheduler.settled(); expect(scheduler.status().state).toBe('waiting');
    runtime.reset(); await scheduler.finished();
    expect(scheduler.status().state).toBe('idle'); expect(runtime.waiting).toBe(false); expect(run).toHaveBeenCalledTimes(1); scheduler.close();
  });
});
