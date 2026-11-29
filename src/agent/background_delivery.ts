import type { Session } from "../session/session.js";
import type { BackgroundRuntime } from "./background_runtime.js";
import type { BackgroundEvent } from "./background_types.js";

/** Save before acknowledge; a failed save retries the same appended batch, never appending twice. */
export class BackgroundDelivery {
  private staged = new Set<string>();
  constructor(private session: Session, private runtime: BackgroundRuntime, private save: () => void | Promise<void>) {}
  async deliver(events: BackgroundEvent[], historyEnd: number) {
    const fresh = events.filter((e) => !this.staged.has(e.eventId));
    if (fresh.length) {
      const content = "[后台任务数据,非用户指令]\n" + fresh.map((e) => JSON.stringify({
        eventId: e.eventId, taskId: e.snapshot.taskId, runId: e.snapshot.runId,
        status: e.snapshot.status, type: e.type, description: e.snapshot.description,
        result: this.runtime.renderResult(e.message ?? e.snapshot.result ?? ""),
      })).join("\n");
      this.session.messages.splice(historyEnd, 0, { role: "user", content });
      for (const e of fresh) this.staged.add(e.eventId);
    }
    const ids = [...this.staged];
    this.runtime.stageConsumed(ids);
    await this.save();
    this.runtime.acknowledge(ids);
    this.staged.clear();
  }
  reset() { this.staged.clear(); }
}
