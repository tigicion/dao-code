// 主回合之外的两类模型调用:WebFetch 页面提取与压缩摘要。都关思考、温度 0,用量记入会话与缓存审计。
import { streamChat } from "../client/client.js";
import { resolveExtractModel } from "../tools/fetch_extract.js";
import { getAgentModel } from "../config/model_selection.js";
import type { Provider } from "../config/profiles.js";
import type { Session } from "../session/session.js";
import type { CacheAuditInput } from "../session/cache_audit.js";
import type { ChatMessage } from "../client/types.js";

export interface SideModelDeps {
  /** 活引用:账号切换后下一次调用即用新凭证。 */
  cfg: { apiKey: string; baseUrl: string; provider: Provider };
  session: Session;
  audit(record: CacheAuditInput): void;
}

async function complete(deps: SideModelDeps, agent: CacheAuditInput["agent"], model: string, messages: ChatMessage[]): Promise<string> {
  const gen = streamChat({
    baseUrl: deps.cfg.baseUrl,
    apiKey: deps.cfg.apiKey,
    model,
    messages,
    extra: { thinking: { type: "disabled" }, temperature: 0 },
    onUsage: (u) => {
      deps.session.addUsage(u, model);
      deps.audit({ agent, depth: 0, turn: 0, model, usage: u, sys: "", tools: "", tail: "" });
    },
  });
  let out = "";
  let r = await gen.next();
  while (!r.done) {
    if (r.value.kind === "content") out += r.value.text;
    r = await gen.next();
  }
  return out.trim() || (typeof r.value.content === "string" ? r.value.content.trim() : "");
}

const EXTRACT_INSTRUCTION = "下面是一个网页的纯文本内容,请严格按照<提取要求>从中提取相关信息,只输出提取结果," +
  "不要复述原文、不要寒暄、不要输出提取要求之外的内容。如果页面里确实没有<提取要求>要的信息,明确说明没有,不要编造。";

// WebFetch 每次调用读取当前账号/模型,自定义网关默认继承主模型。
export function createExtractor(deps: SideModelDeps) {
  return (text: string, prompt: string): Promise<string> => {
    const model = resolveExtractModel(process.env.DAO_FETCH_EXTRACT_MODEL, deps.cfg.provider, deps.session.model, deps.cfg.baseUrl);
    return complete(deps, "fetch-extract", model, [{ role: "user", content: `${EXTRACT_INSTRUCTION}\n\n<页面内容>\n${text}\n</页面内容>\n\n<提取要求>\n${prompt}\n</提取要求>` }]);
  };
}

// 压缩指令:先 <分析> 草稿过一遍,再 <摘要> 输出 9 个固定小节;不丢技术细节/决策/用户原话。
const COMPACT_INSTRUCTION = `现在把以上对话压缩成一份详尽的中文摘要,供你在上下文被清空后无缝接着工作。只有这份摘要和最近几条原文会被保留。

如果对话开头有【早期对话摘要】,它是更早内容的摘要:把它和其后的新内容合并成【一份完整的新摘要】,保留其中仍然有效的信息,删掉已过时的部分,不要照抄后再追加。

先在 <分析> 里按时间顺序过一遍:用户的每个请求和纠正、你做了什么、关键决策及理由、具体的文件/函数/命令/报错、未完成的事。然后在 <摘要> 里按下列小节输出:

1. 目标与用户原话:用户要什么,逐条引用用户的关键原话(尤其是纠正和偏好)
2. 约束与偏好:用户提出的要求、禁止事项、风格偏好
3. 已完成:做完的事,附具体文件与改动
4. 进行中:压缩前正在做什么,做到哪一步,含文件名与关键代码
5. 关键决策:做过的选择及理由,包括被否决的方案
6. 错误与修复:遇到的错误、原因、怎么解决的
7. 下一步:接下来要做的事,只列与用户最近请求一致的
8. 关键数据:继续工作必需的具体值(路径、命令、配置、ID、数字、测试结果)
9. 文件:读过的文件、改过的文件(两个列表)

只输出 <分析> 和 <摘要> 两个块,不要寒暄。`;

// 压缩用:compact.ts 传来 [system, ...待摘要],尾部追加压缩指令。待摘要段逐字节 = 主循环上次已发的前缀,
// 故用主模型时命中主对话热缓存。默认主模型是为摘要质量/长任务续接更稳;DAO_SUMMARY_MODEL 可覆盖(冷发、不命中缓存)。
export function createSummarizer(deps: SideModelDeps) {
  return async (msgs: ChatMessage[]): Promise<string> => {
    const model = getAgentModel(process.env.DAO_SUMMARY_MODEL, deps.session.model);
    const out = await complete(deps, "summary", model, [...msgs, { role: "user", content: COMPACT_INSTRUCTION }]);
    // 剥掉 <分析> 草稿,只留 <摘要>(没标签则用全文)。
    const m = out.match(/<摘要>([\s\S]*?)<\/摘要>/);
    return (m ? m[1]! : out).trim() || "(摘要为空)";
  };
}
