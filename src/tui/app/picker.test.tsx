import React, { useEffect, useState } from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { Text, useInput } from "ink";
import { t } from "../../i18n/i18n.js";
import { usePicker, PickerList, type PickerItem, type PickerOpts } from "./picker.js";

const UP = "\x1B[A";
const DOWN = "\x1B[B";
afterEach(cleanup);

// 测试宿主:挂载后立即 open,把 resolve 结果交给 onDone。
function Host({ items, opts, onDone }: { items: PickerItem<string>[]; opts: PickerOpts<string>; onDone: (v: string | null) => void }) {
  const picker = usePicker<string>();
  useEffect(() => { void picker.open(items, opts).then(onDone); }, []);
  useInput((ch, key) => { picker.handleKey(ch, key); });
  return picker.state ? <PickerList state={picker.state} bg="dark" /> : null;
}

const mk = (n: number): PickerItem<string>[] => Array.from({ length: n }, (_, i) => ({ label: `item-${i + 1}`, value: `v${i + 1}` }));

async function mount(items: PickerItem<string>[], opts: Partial<PickerOpts<string>> = {}) {
  const onDone = vi.fn();
  const ui = render(<Host items={items} opts={{ title: "标题", ...opts }} onDone={onDone} />);
  await vi.waitFor(() => expect(ui.lastFrame()).toContain("标题"));
  // 按键逐个写入并等到帧稳定(焦点行变化)再继续,避免异步一跳导致的 flake。
  const press = async (s: string, expectFrame?: string) => {
    ui.stdin.write(s);
    if (expectFrame) await vi.waitFor(() => expect(ui.lastFrame()).toContain(expectFrame));
    else await new Promise((r) => setTimeout(r, 20));
  };
  return { ui, onDone, press };
}

describe("usePicker / PickerList", () => {
  it("↑↓ 在首尾钳制,⏎ resolve 当前项", async () => {
    const { onDone, press } = await mount(mk(3));
    await press(UP, "❯ 1. item-1"); // 首项再 ↑ 不越界
    await press(DOWN, "❯ 2. item-2");
    await press(DOWN, "❯ 3. item-3");
    await press(DOWN, "❯ 3. item-3"); // 末项再 ↓ 不越界
    await press("\r");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v3"));
  });

  it("Esc resolve null 并关闭", async () => {
    const { ui, onDone, press } = await mount(mk(3));
    await press("\x1B");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(null));
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain("标题"));
  });

  it("数字键选可见窗口里的第 N 项", async () => {
    const { ui, onDone, press } = await mount(mk(15), { initial: 14 });
    // 15 项:"1" 可能是 1 或 1x,先跳到第 1 项等下一位;再按 "2" → 12 直接选中
    await press("1", "❯  1. item-1");
    expect(onDone).not.toHaveBeenCalled();
    await press("6"); // 16 越界,忽略
    expect(onDone).not.toHaveBeenCalled();
    expect(ui.lastFrame()).toContain("❯  1. item-1");
    await press("2");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v12"));
  });

  it("0 项显示空态,方向键/回车无效,Esc 可关闭", async () => {
    const { ui, onDone, press } = await mount([], { empty: { text: "什么都没有", dim: true } });
    expect(ui.lastFrame()).toContain("什么都没有");
    await press(DOWN);
    await press("\r");
    await press("1");
    expect(onDone).not.toHaveBeenCalled();
    await press("\x1B");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(null));
  });

  it("15 项:窗口 10 行随焦点滚动,并提示上下剩余", async () => {
    const { ui, press } = await mount(mk(15));
    let f = ui.lastFrame()!;
    expect(f).toContain("item-10");
    expect(f).not.toContain("item-11");
    expect(f).toContain(t("ui.resume.moreBelow", 5)); // 下方还有 5 项
    for (let i = 0; i < 14; i++) await press(DOWN);
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("❯ 15. item-15")); // 编号是全局序号,滚动后不变
    f = ui.lastFrame()!;
    expect(f).toContain(t("ui.resume.more", 5)); // 上方 5 项滚出窗口
    expect(f).toContain("item-6");
    expect(f).not.toMatch(/item-5\b/);
  });

  it("编号是全局序号且滚动不变;键入的编号即选中该行", async () => {
    const { ui, onDone, press } = await mount(mk(15));
    for (let i = 0; i < 12; i++) await press(DOWN);
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("❯ 13. item-13"));
    expect(ui.lastFrame()).toContain(" 6. item-6"); // 窗口首行仍是它自己的序号,不重新从 1 编
    await press("9"); // 90 > 15,不可能再有下一位 → 立即选中
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v9"));
  });

  it("多位编号可用回车确认前缀;其它键打断输入", async () => {
    const { onDone, press } = await mount(mk(15));
    await press("1", "❯  1. item-1");
    await press(DOWN, "❯  2. item-2"); // ↓ 打断,半截编号作废
    await press("1", "❯  1. item-1");
    await press("\r");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v1"));
  });

  it("≤9 项时数字键立即选中", async () => {
    const { onDone, press } = await mount(mk(5));
    await press("3");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v3"));
  });

  it("digits:false 时不渲染编号", async () => {
    const { ui } = await mount(mk(2), { digits: false });
    expect(ui.lastFrame()).toContain("❯ item-1");
    expect(ui.lastFrame()).not.toContain("1. item-1");
  });

  it("extraRows 接在条目后面可选;onPick 返回 true 时不关闭", async () => {
    const onPick = vi.fn((item: PickerItem<string>) => item.value === "stay");
    const { ui, onDone, press } = await mount(mk(1), { extraRows: [{ label: "留下", value: "stay" }], onPick });
    await press("2");
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    expect(ui.lastFrame()).toContain("留下");
    await press("1");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("v1"));
  });

  it("onKey 先于默认处理,返回 true 即吞掉按键", async () => {
    const onKey = vi.fn((_ch: string, key: { escape: boolean }) => key.escape);
    const { onDone, press } = await mount(mk(2), { onKey });
    await press("\x1B");
    expect(onKey).toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("选中后调用方立即弹出的输入组件,第一下按键就能收到", async () => {
    const got: string[] = [];
    function Echo() { useInput((ch) => { got.push(ch); }); return <Text>ECHO</Text>; }
    function Chain() {
      const picker = usePicker<string>();
      const [next, setNext] = useState(false);
      useEffect(() => { void picker.open(mk(2), { title: "标题" }).then(() => setNext(true)); }, []);
      useInput((ch, key) => { picker.handleKey(ch, key); });
      return next ? <Echo /> : picker.state ? <PickerList state={picker.state} bg="dark" /> : null;
    }
    const ui = render(<Chain />);
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("标题"));
    ui.stdin.write("\r");
    for (let i = 0; i < 500 && !ui.lastFrame()!.includes("ECHO"); i++) await new Promise((r) => setImmediate(r));
    ui.stdin.write("q"); // 帧一出现就按键
    await vi.waitFor(() => expect(got).toContain("q"));
  });
});
