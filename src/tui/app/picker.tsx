import React, { useReducer, useRef } from "react";
import { Box, Text, type Key } from "ink";
import { semHex, type Semantic } from "../theme.js";
import { t } from "../../i18n/i18n.js";
import type { AppDeps } from "./types.js";

// 通用列表选择器:↑↓ 移动(首尾钳制)、⏎ 选中、Esc 取消、1-9 选可见窗口里的第 N 行。
// 选中/取消通过 open() 返回的 Promise 回传;各选择器的特殊键位走 onKey / onPick。

export type PickerItem<T> = { label: string; value: T };

export interface PickerCtl<T> {
  /** 原地替换条目/选项(不关闭);idx 省略则保持当前焦点(钳制到新长度)。 */
  update(items: PickerItem<T>[], opts?: Partial<PickerOpts<T>>, idx?: number): void;
  /** 关闭并 resolve。 */
  close(value: T | null): void;
}

export interface PickerOpts<T> {
  title: string;
  accent?: Extract<Semantic, "jade" | "gold">; // 边框/标题/焦点色,默认 jade
  subtitle?: string; // 标题下一行暗色说明
  empty?: { text: string; dim?: boolean }; // 0 项时的空态行
  footer?: string[]; // 列表下方暗色提示行
  extraRows?: PickerItem<T>[]; // 接在条目后的附加行(如账户的"添加/删除")
  initial?: number; // 初始焦点
  window?: number | (() => number); // 可见行数,默认 10
  digits?: boolean; // 1-9 直选可见窗口第 N 行,默认开;开启时由 PickerList 给前 9 个可见行加编号,调用方的 label 不要自带编号
  more?: (dir: "above" | "below", n: number) => string; // 滚动提示文案
  /** 先于默认键位处理;返回 true 表示已处理。current = 焦点行。 */
  onKey?(ch: string, key: Key, current: PickerItem<T> | undefined, ctl: PickerCtl<T>): boolean;
  /** 选中某行时调用;返回 true 表示已处理、选择器保持打开。 */
  onPick?(item: PickerItem<T>, ctl: PickerCtl<T>): boolean;
}

export interface PickerState<T> {
  id: number;
  items: PickerItem<T>[];
  idx: number;
  opts: PickerOpts<T>;
  resolve: (v: T | null) => void;
}

const DEFAULT_WINDOW = 10;
const defaultMore = (dir: "above" | "below", n: number) => t(dir === "above" ? "ui.resume.more" : "ui.resume.moreBelow", n);

const pickerRows = <T,>(s: Pick<PickerState<T>, "items" | "opts">): PickerItem<T>[] =>
  s.opts.extraRows?.length ? [...s.items, ...s.opts.extraRows] : s.items;

/** 可见窗口 [start, end):焦点居中,贴边时不留空。 */
function pickerWindow<T>(s: Pick<PickerState<T>, "items" | "opts" | "idx">): { start: number; end: number; rows: PickerItem<T>[] } {
  const rows = pickerRows(s);
  const w = s.opts.window;
  const win = Math.max(1, typeof w === "function" ? w() : w ?? DEFAULT_WINDOW);
  const start = Math.max(0, Math.min(s.idx - Math.floor(win / 2), rows.length - win));
  return { start, end: Math.min(rows.length, start + win), rows };
}

export function usePicker<T>() {
  const ref = useRef<PickerState<T> | null>(null);
  const seq = useRef(0);
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const set = (s: PickerState<T> | null) => { ref.current = s; rerender(); };

  const ctlFor = (id: number): PickerCtl<T> => ({
    update(items, opts, idx) {
      const cur = ref.current;
      if (!cur || cur.id !== id) return; // 已关闭或被新选择器取代
      const next = { ...cur, items, opts: { ...cur.opts, ...opts } };
      const n = pickerRows(next).length;
      set({ ...next, idx: Math.max(0, Math.min(Math.max(0, n - 1), idx ?? cur.idx)) });
    },
    close(value) {
      const cur = ref.current;
      if (!cur || cur.id !== id) return;
      // 先 resolve 再清状态(与旧实现顺序一致):调用方的后续 setState(如紧接着弹出的密钥输入)排在本次
      // 同步渲染之前的微任务里,与关闭合并进同一次同步提交,新组件的 useInput 随提交立即订阅,紧跟的按键不丢。
      cur.resolve(value);
      set(null);
    },
  });

  // 一个实例可先后承载不同值类型的选择器(App 的模态选择器用 usePicker<unknown>),故 open 按调用定型。
  const open = <V extends T = T>(items: PickerItem<V>[], opts: PickerOpts<V>): Promise<V | null> =>
    new Promise<V | null>((resolve) => {
      ref.current?.resolve(null); // 新开顶替旧的:旧的视为取消
      const id = ++seq.current;
      const n = (opts.extraRows?.length ?? 0) + items.length;
      const idx = Math.max(0, Math.min(Math.max(0, n - 1), opts.initial ?? 0));
      set({ id, items, opts, idx, resolve: resolve as (v: T | null) => void } as PickerState<T>);
    });

  /** 处理一次按键;选择器打开时吞掉所有按键并返回 true。 */
  const handleKey = (ch: string, key: Key): boolean => {
    const s = ref.current;
    if (!s) return false;
    const ctl = ctlFor(s.id);
    const { start, end, rows } = pickerWindow(s);
    if (s.opts.onKey?.(ch, key, rows[s.idx], ctl)) return true;
    if (key.escape) { ctl.close(null); return true; }
    if (!rows.length) return true;
    const move = (d: number) => set({ ...s, idx: Math.max(0, Math.min(rows.length - 1, s.idx + d)) });
    if (key.upArrow) { move(-1); return true; }
    if (key.downArrow) { move(1); return true; }
    const pick = (i: number) => {
      const item = rows[i]!;
      if (!s.opts.onPick?.(item, ctl)) ctl.close(item.value);
    };
    if (s.opts.digits !== false && /^[1-9]$/.test(ch)) {
      const i = start + Number(ch) - 1;
      if (i < end) pick(i);
      return true;
    }
    if (key.return) pick(s.idx);
    return true;
  };

  return {
    state: ref.current,
    open,
    handleKey,
    update: (items: PickerItem<T>[], opts?: Partial<PickerOpts<T>>, idx?: number) => { if (ref.current) ctlFor(ref.current.id).update(items, opts, idx); },
    close: () => { if (ref.current) ctlFor(ref.current.id).close(null); },
  };
}

export function PickerList<T>({ state, bg }: { state: PickerState<T>; bg: AppDeps["welcome"]["bg"] }) {
  const c = (sem: Semantic) => semHex(sem, bg);
  const { opts } = state;
  const accent = opts.accent ?? "jade";
  const more = opts.more ?? defaultMore;
  const { start, end, rows } = pickerWindow(state);
  const numbered = opts.digits !== false; // 编号 = 选中该行的数字键(按可见窗口计)
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={c(accent)} paddingX={1}>
      <Text color={c(accent)}>{opts.title}</Text>
      {opts.subtitle ? <Text color={c("dim")}>{opts.subtitle}</Text> : null}
      {rows.length === 0 ? (
        opts.empty ? <Text color={opts.empty.dim ? c("dim") : undefined}>{opts.empty.text}</Text> : null
      ) : (
        <>
          {start > 0 ? <Text color={c("dim")}>{more("above", start)}</Text> : null}
          {rows.slice(start, end).map((row, j) => {
            const focused = start + j === state.idx;
            return (
              <Text key={start + j} color={c(focused ? accent : "ink")}>
                {focused ? "❯ " : "  "}{numbered ? (j < 9 ? `${j + 1}. ` : "   ") : ""}{row.label}
              </Text>
            );
          })}
          {end < rows.length ? <Text color={c("dim")}>{more("below", rows.length - end)}</Text> : null}
        </>
      )}
      {opts.footer?.map((line, i) => <Text key={`f${i}`} color={c("dim")}>{line}</Text>)}
    </Box>
  );
}
