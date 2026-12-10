import { createInterface, type Interface } from "node:readline/promises";

export interface LineReader {
  /** 打印提示并读一行;EOF/stdin 已读完返回 ""。 */
  ask(prompt: string): Promise<string>;
  close(): void;
}

// 懒创建 readline:仅「目录信任问答 / 首启后 Ink 未接管时的提问回退」需要。
// Ink 交互态绝不创建 readline——readline 会接管 stdin,其 create+close 周期会破坏 stdin 状态,
// 导致 Ink 接管后立刻收到 EOF/退出(表现为渲染一帧就退回 shell)。不碰它,Ink 的 useInput keep-alive 才正常。
export function createLineReader(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout): LineReader {
  let rl: Interface | null = null;
  const lineQueue: string[] = [];
  const lineWaiters: Array<(line: string | null) => void> = [];
  let closed = false;
  const ensureRl = () => {
    if (rl) return;
    rl = createInterface({ input, output });
    rl.on("line", (line) => {
      const w = lineWaiters.shift();
      if (w) w(line);
      else lineQueue.push(line);
    });
    rl.on("close", () => {
      closed = true;
      for (const w of lineWaiters) w(null);
      lineWaiters.length = 0;
    });
  };
  const nextLine = (): Promise<string | null> => {
    // stdin 已被一次性提示读完(管道输入):不会再有行,也不会再触发 close,直接按 EOF 处理。
    if (input.readableEnded) return Promise.resolve(null);
    ensureRl();
    if (lineQueue.length) return Promise.resolve(lineQueue.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise((res) => lineWaiters.push(res));
  };
  return {
    ask: async (prompt) => {
      output.write(prompt);
      return (await nextLine()) ?? "";
    },
    close: () => { rl?.close(); },
  };
}
