import type { ChatMessage, ContentPart, Usage } from "../client/types.js";

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

export class Session {
  messages: ChatMessage[];
  model: string;
  // 本会话累计 token 用量(含 cache 命中/未命中),供 /cost 与退出摘要算命中率。
  readonly usage: UsageTotals = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 };
  // Q1 真实上下文 token:主模型最近一次调用的 prompt_tokens(比 chars/3 估算准,尤其中文)。供压缩触发用。
  lastPromptTokens?: number;
  // 主循环最近一次请求实际发出的 messages 长度(=已被 DeepSeek 缓存的前缀边界)。
  // 蒸馏据此 slice,只发已缓存的前缀(不含回合后追加的最终回应/中途注入),命中热缓存。
  lastSentLength = 0;
  private readonly systemPrompt: string;
  // P0-1 前缀缓存埋点:记录上一次 API 调用的输入规模与命中率,用于检测"前缀被改写导致命中骤降"。
  private lastCall?: { promptTokens: number; hitRatio: number };
  private cacheBustWarner?: (info: { from: number; to: number; promptTokens: number; changed: string[] }) => void;
  // P1-47 缓存归因:记录每次请求的"影响缓存的前缀维度"指纹(模型/系统提示/工具集/尾部注入),
  // 命中骤降时对比上一次,指出是哪一维变了(便于定位"谁破了缓存")。
  private prevFp?: Record<string, string>;
  private curFp?: Record<string, string>;

  constructor(systemPrompt: string, model: string) {
    this.systemPrompt = systemPrompt;
    this.model = model;
    this.messages = [{ role: "system", content: systemPrompt }];
  }

  // 注册"前缀缓存疑似被破"回调(--verbose 下打日志)。前缀缓存是 dao 的成本差异化,
  // 命中骤降通常意味着压缩/注入意外改写了消息前缀——埋点让这种回归可见。
  onCacheBust(fn: (info: { from: number; to: number; promptTokens: number; changed: string[] }) => void): void {
    this.cacheBustWarner = fn;
  }

  // 每次请求前由 loop 调用:登记本次影响缓存的维度指纹(值应为短哈希/标识)。
  notePrefix(fp: Record<string, string>): void {
    this.prevFp = this.curFp;
    this.curFp = fp;
  }

  addUsage(u: Usage, model: string = this.model): void {
    this.usage.promptTokens += u.prompt_tokens ?? 0;
    this.usage.completionTokens += u.completion_tokens ?? 0;
    this.usage.cacheHitTokens += u.prompt_cache_hit_tokens ?? 0;
    this.usage.cacheMissTokens += u.prompt_cache_miss_tokens ?? 0;
    // Q1:记录主模型的真实输入 token(= 当前上下文规模),供压缩触发用真实值而非估算。
    if (model === this.model && u.prompt_tokens) this.lastPromptTokens = u.prompt_tokens;

    // 本次调用的命中率;只在"输入够大(非首问/短问)"时参与骤降判定,避免误报。
    const prompt = u.prompt_tokens ?? 0;
    const ratio = prompt > 0 ? (u.prompt_cache_hit_tokens ?? 0) / prompt : 0;
    if (prompt >= 4000) {
      // 上一回合命中高(前缀健康)、本回合骤降 ≥0.5 → 多半是前缀被改写。
      if (this.lastCall && this.lastCall.hitRatio >= 0.5 && this.lastCall.hitRatio - ratio >= 0.5) {
        this.cacheBustWarner?.({ from: this.lastCall.hitRatio, to: ratio, promptTokens: prompt, changed: this.changedDims() });
      }
      this.lastCall = { promptTokens: prompt, hitRatio: ratio };
    }
  }

  // 对比相邻两次请求的前缀指纹,返回变化的维度名(归因)。
  private changedDims(): string[] {
    if (!this.prevFp || !this.curFp) return [];
    const keys = new Set([...Object.keys(this.prevFp), ...Object.keys(this.curFp)]);
    return [...keys].filter((k) => this.prevFp![k] !== this.curFp![k]);
  }

  // cache 命中 token 占输入 token 的比例(0–1)。无输入时返回 0。
  cacheHitRatio(): number {
    return this.usage.promptTokens > 0 ? this.usage.cacheHitTokens / this.usage.promptTokens : 0;
  }

  usageSummary(): string {
    const { promptTokens, completionTokens, cacheHitTokens } = this.usage;
    if (promptTokens === 0) return "本会话暂无 token 统计。";
    const pct = (this.cacheHitRatio() * 100).toFixed(1);
    return `本会话用量:输入 ${promptTokens} tok(cache 命中 ${cacheHitTokens},命中率 ${pct}%)· 输出 ${completionTokens} tok`;
  }

  addUser(content: string | ContentPart[]): void {
    this.messages.push({ role: "user", content });
  }

  clear(): void {
    this.messages = [{ role: "system", content: this.systemPrompt }];
    this.lastPromptTokens = undefined; // 清空后上下文用量归零,StatusBar/shouldCompact 不再误报旧值
    this.lastSentLength = 0;
    // /clear 应彻底重置本会话用量统计:Input/Output/Cache hit/Cost 都归零,
    // 否则 StatusBar 仍显示清空前的累计值,与"已清空对话"的语义矛盾。
    this.usage.promptTokens = 0;
    this.usage.completionTokens = 0;
    this.usage.cacheHitTokens = 0;
    this.usage.cacheMissTokens = 0;
    this.lastCall = undefined;
  }

  setModel(model: string): void {
    this.model = model;
  }

}
