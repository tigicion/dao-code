import type { Capabilities } from "../capabilities.js";
import type { Background } from "../background.js";
import type { WelcomeInfo } from "../banner.js";
import type { Maxim } from "../maxim.js";
import type { TurnEvents } from "../render.js";
import type { ApprovalPrompt } from "../../approval/types.js";
import type { Provider } from "../../config/profiles.js";
import type { AccountModels } from "../../config/model_catalog.js";
import type { ContentPart } from "../../client/types.js";
import type { TabAttention } from "../tab_attention.js";
import type { Semantic } from "../theme.js";

// 语义色 → 当前背景下的终端色值(随 /theme 切换)。
export type Paint = (sem: Semantic) => string;

// transcript 里一条已完成的条目(进 <Static>,终端原生滚动)。
export type TranscriptItem =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string }
  | { id: number; kind: "reasoning"; text: string } // 模型思考(暗色,留历史,复刻 CC)
  | { id: number; kind: "tool"; label: string; detail: string; ok: boolean; output?: string[]; rawArgs?: string; echo?: boolean }
  | { id: number; kind: "diff"; path: string; removed: string[]; added: string[]; lang: string; startLine?: number; rows?: string[] }
  | { id: number; kind: "todo"; items: { status: "pending" | "in_progress" | "completed"; content: string }[] }
  | { id: number; kind: "notice"; text: string };

// 当前回合的动态区(小,流式中重渲染)。
export interface LiveState {
  reasoning: string;
  content: string;
  tools: string[];
  toolCount: number; // 本回合累计工具调用数(进度可见性)
  lastActivity: string; // 最近一次工具的意图标签,如「读取 src/foo.ts」
}

export interface StatusInfo {
  model: string;
  accountName?: string; // 当前激活的 profile 名(显示在 StatusBar 模型名前)
  permMode?: string; // 有效权限模式:default/bypassPermissions
  promptTokens: number;
  completionTokens: number;
  cacheHitRatio: number;
  yolo: boolean;
  longTask?: boolean; // 长任务自主模式(含原 Coordinator 阶段化编排)
  branch?: string;
  contextPct: number; // 当前上下文占窗口的百分比
  contextWindow: number; // 上下文窗口大小(tok)
  contextUsed: number; // 已用上下文(tok)
  version?: string; // dao-code 版本号(不带 v 前缀)
  sessionId?: string; // 当前会话 id(.dao/sessions/<id>),便于对照 /audit、session 日志排查
}

export interface AppDeps {
  // 只读实时快照；查看时不消费 TaskOutput 游标或通知。
  listAgentTasks?: () => import("../../agent/tasks.js").BgTask[];
  scheduler?: import("../../agent/session_scheduler.js").SessionScheduler;
  bindEvents?: (events: TurnEvents) => void;
  welcome: { info: WelcomeInfo; caps: Capabilities; bg: Background; maxim: Maxim };
  // 首启 onboarding 已自行展示过 banner;真→App 不再渲染 <Welcome>(避免重复)。
  skipBanner?: boolean;
  // 跑一个用户回合:由 index 绑定真实 session/registry/gate;App 提供 events(喂 state)与 signal(ESC 取消)。
  submit: (text: string | ContentPart[], hooks: { events: TurnEvents; signal: AbortSignal }) => Promise<void>;
  // 内置斜杠命令表(补全菜单、Tab 补全与"是否先暂停"判断共用;顺序即菜单顺序)。
  commands: import("../../commands/slash.js").SlashCommand[];
  // 斜杠命令分发(命令表 → 自定义命令 → 技能 /slug;展开成 prompt 的跑一个回合)。
  runCommand: (line: string) => { handled: boolean; output?: string; exit?: boolean; compact?: boolean; prompt?: string; clearTranscript?: boolean; resumeItems?: TranscriptItem[] } | Promise<{ handled: boolean; output?: string; exit?: boolean; compact?: boolean; prompt?: string; clearTranscript?: boolean; resumeItems?: TranscriptItem[] }>;
  compact: () => Promise<{ before: number; after: number }>;
  getStatus: () => StatusInfo;
  // verbose/debug 模式:展示工具原样参数、工具结果全量、思考全量(默认显意图 + 截断)。
  verbose?: boolean;
  // Shift+Tab 循环权限模式(CC 风格);返回切换后的模式标签用于提示。省略则不绑定。
  cycleMode?: () => string;
  // App 挂载后注册自己的审批/提问模态,供 index 的 gate 与 ctx.ask 委派。
  register: (ui: { approvalPrompt: ApprovalPrompt; askUser: (q: string) => Promise<string>; askChoice: (q: string, options: string[], multi?: boolean, meta?: import("../../tools/types.js").ChoiceMeta) => Promise<string> }) => void;
  // 桌面通知(标题, 正文);省略则不通知。审批/提问弹窗展示时调用一次,让切走的用户知道 dao 在等确认。
  notify?: (title: string, message: string) => void;
  // 标签标题圆点:需要输入或回合完成时点亮,查看/输入后清除。
  tabAttention?: Pick<TabAttention, "mark" | "clear"> & Partial<Pick<TabAttention, "setTitle">>;
  // 只读内存中的会话名:手动命名优先,其次首条任务摘录;不触发模型或磁盘读取。
  getTabName?: () => string | undefined;
  // @文件补全:给前缀(子串),返回匹配的工作区相对路径(已截断);省略则不补全。
  completeFiles?: (prefix: string) => string[];
  // /resume 无参时的交互选择:返回本工作区历史会话(已按最近排序),App 弹出上下选择器;省略则退回文本列表。
  listResume?: () => { id: string; label: string }[];
  // 续跑:用上次会话重建的 transcript 初始条目(已带 id)。
  initialItems?: TranscriptItem[];
  // 订阅后台任务状态变化(完成/失败/取消)→ 触发 UI 刷新与通知处理。
  subscribeTasks?: (cb: () => void) => void | (() => void);
  // 当前运行中的后台任务数(状态栏展示)。
  runningTasks?: () => number;
  // 当前运行中的后台 shell 数(状态栏展示)。
  runningShells?: () => number;
  // Ctrl+B:把当前正在前台跑的调用(Bash/Agent)转成后台。返回本次触发转后台的数量
  // (供 App 决定要不要提示;0 = 没有前台调用在跑,静默不提示)。省略则不绑定这个快捷键。
  convertForegroundToBackground?: () => number;
  // 运行中排队的用户补充输入(steering):敲回车时调用,推进真正的队列(index 侧),
  // 下一个工具轮边界由 runTurn 的 onBoundary 消费——不用等当前这一整个回合跑完。
  queueSteering?: (text: string) => void;
  // 取走并清空排队队列的全部内容:ESC 取消排队时用(丢弃返回值,不回填输入框);
  // 回合结束后仍有残留(极窄竞态窗口未被消费)时的兜底路径也用它取走内容开新回合补上。
  drainSteering?: () => string[];
  // 账户(profile)交互:/account 无参弹选择器(切换/增/删,空列表直接走粘贴引导)。省略则退回文本命令。
  listAccounts?: () => { name: string; active: boolean; detail: string }[];
  switchAccount?: (name: string) => void | boolean | Promise<boolean>;
  removeAccount?: (name: string) => void | boolean | Promise<boolean>;
  addAccount?: (key: string, name?: string, provider?: Provider, baseUrl?: string, model?: string) => Promise<{ ok: boolean; name?: string; reason?: string }>; // 校验+持久化+激活(baseUrl/model 供自定义网关)
  fetchGatewayModels?: (baseUrl: string, key: string) => Promise<string[]>; // 拉自定义网关 /models 列表(失败返回 [],引导据此回退手动输入)
  listAccountModels?: () => Promise<AccountModels | null>; // null 表示目录不可用
  // 技能(skill)交互:/skills 无参弹选择器(逐个开关 + 批量内置/第三方)。省略则退回文本命令。
  listSkills?: () => { name: string; on: boolean; source: string; detail: string }[];
  setSkillEnabled?: (name: string, on: boolean) => void; // 开/关单个技能(写禁用集,即时生效)
  batchSkills?: (scope: "bundled" | "installed" | "all", on: boolean) => void; // 批量开关(内置/第三方/全部)
  // 可 /调用的 skill 列表(斜杠命令面板 + Tab 补全用):返回 slug(含 namespace:前缀) + 简述。
  // 仅含 userInvocable !== false 且未被禁用的技能。省略则斜杠面板不列 skill。
  listInvocableSkills?: () => { slug: string; description: string }[];
  // 模型交互:/model 无参弹选择器(当前 profile provider 下的可选模型)。省略则退回文本循环命令。
  listModels?: () => { model: string; active: boolean }[];
}
