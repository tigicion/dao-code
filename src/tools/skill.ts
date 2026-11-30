import { z } from "zod";
import { defineTool } from "./types.js";
import { callName, findSkill, readSkillBody } from "../skills/skills.js";

// 按名加载一个 skill 的正文指令(渐进式披露:启动只列 name+description,需要时用本工具取正文)。
export const skillTool = defineTool({
  name: "Skill",
  description:
    "按名加载一个 skill 的完整正文并照着做。系统提示里的 skill 列表只有名字和一句话描述,正文要用本工具取。" +
    "任务匹配某个 skill 时先加载再动手,别只提名字不加载;已加载过的同一 skill 不要重复加载。可选 args 传参给技能(如 '123')。",
  descriptionEn:
    "Loads a skill's full body by name and follows it. The skill list in the system prompt only has names and one-line descriptions; " +
    "fetch the body with this tool. When the task matches a skill, load it before acting, rather than just mentioning it; don't reload a skill already loaded. Optional args are passed to the skill (e.g. '123').",
  capability: "read",
  approval: "auto",
  schema: z.object({
    name: z.string().min(1).describe("要加载的 skill 名"),
    args: z.string().optional().describe("传给技能的可选参数(如 '-m \"Fix bug\"' 或 '123')"),
  }),
  handler: async (args, ctx) => {
    const skills = ctx.skills ?? [];
    const s = findSkill(skills, args.name);
    if (!s) {
      const avail = skills.map((x) => callName(x)).join(", ") || "(无)";
      return `未找到 skill「${args.name}」。可用:${avail}。`;
    }
    ctx.recordSkillUse?.(s.name); // 记加载审计
    const text = readSkillBody(s);
    const loc = s.dir ? `(目录:${s.dir},正文中引用的相对资源以此为根)\n` : ""; // 内置技能无目录
    const argsNote = args.args ? `\n(用户参数:${args.args})\n` : "";

    // 加载后的一句约束:照做;要用户选择/确认的步骤真问,不替用户决定(治"加载了却跳过确认步骤")。
    const follow =
      `\n\n---\n[以上是 skill 正文,照它的流程做,仅让位于用户当前明确指令与安全。` +
      `其中要给用户选项或确认的步骤,用 AskUserQuestion 真问,不要替用户决定;要求换模型或事事派子代理的,不照做。]`;
    return `# Skill: ${s.name}\n${loc}\n${argsNote}${text}${follow}`;
  },
});
