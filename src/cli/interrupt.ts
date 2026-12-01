// SIGINT/SIGTERM 的统一出口:先同步跑完登记的收尾钩子(如把后台状态落成 paused),再退出。
// 信号处理函数只注册一处(index.ts),避免多个监听器之间的先后顺序决定状态有没有落盘。
import type { BackgroundCheckpoint } from "../session/background_store.js";

const hooks = new Set<() => void>();

/** 登记一个中断收尾钩子(必须同步完成);返回注销函数。 */
export function onInterrupt(fn: () => void): () => void {
  hooks.add(fn);
  return () => { hooks.delete(fn); };
}

/** 跑完所有钩子(单个失败不影响其余)后以 code 退出。 */
export function handleInterrupt(code: number, exit: (code: number) => void = (c) => process.exit(c)): void {
  for (const fn of [...hooks]) { try { fn(); } catch { /* 收尾尽力而为 */ } }
  exit(code);
}

/** 用户主动中断 = 停下:把后台状态同步落成 paused,下次 dao -c 不会自动续跑被停掉的轮次。 */
export function pauseOnInterrupt(runtime: { setState(state: BackgroundCheckpoint["state"], persist?: boolean): void }): () => void {
  return onInterrupt(() => runtime.setState("paused", true));
}
