import { describe, it, expect } from "vitest";
import { buildSystemPrompt, LONG_TASK_DIRECTIVE, LONG_TASK_DIRECTIVE_EN } from "./system_prompt.js";

describe("buildSystemPrompt (zh)", () => {
  const prompt = buildSystemPrompt({
    modelId: "deepseek-v4-pro",
    toolSummaries: "- Read:读文件\n- Write:写文件",
    projectInstructions: "### DAO.md @ .\n这是项目指令内容",
  });

  it("contains the identity line", () => {
    expect(prompt).toContain("交互式智能助手");
  });

  it("injects the tool summaries", () => {
    expect(prompt).toContain("- Read:读文件");
    expect(prompt).toContain("- Write:写文件");
  });

  it("model self-identification (zh): states model id + vision support", () => {
    expect(prompt).toContain("你当前运行的模型是 deepseek-v4-pro");
    expect(prompt).toContain("不支持图片输入");
    const visionPrompt = buildSystemPrompt({ modelId: "kimi-k3", toolSummaries: "- a:b" });
    expect(visionPrompt).toContain("你当前运行的模型是 kimi-k3");
    expect(visionPrompt).toContain("这个模型支持图片输入");
  });


  it("reflectChallengerEnabled 默认关闭 → 整段审视/反思提醒都不出现", () => {
    expect(prompt).not.toContain("[审视者]");
    expect(prompt).not.toContain("[纠偏者]");
    expect(prompt).not.toContain("[反思]");
    expect(prompt).not.toContain("审视与反思提醒"); // 两个开关都关时,整段标题+正文都被去掉
  });

  it("reflectChallengerEnabled:true(单开)→ 只提审视者/纠偏者,不提 [反思]", () => {
    const p = buildSystemPrompt({
      modelId: "deepseek-v4-pro",
      toolSummaries: "- Read:读文件",
      reflectChallengerEnabled: true,
    });
    expect(p).toContain("[审视者]");
    expect(p).toContain("[纠偏者]");
    expect(p).not.toContain("[反思]");
  });

  it("项目指令注入到独立段落", () => {
    expect(prompt).toContain("# 项目指令");
    expect(prompt).toContain("这是项目指令内容");
  });

  it("权威层级第4条不含括号引用", () => {
    expect(prompt).not.toContain("见下方");
    expect(prompt).not.toContain("{project_instruction_files}");
  });

  it("leaves no unfilled placeholders", () => {
    expect(prompt).not.toMatch(/\{[a-z_]+\}/);
  });

  it("defaults project instructions to (无) when omitted", () => {
    const p2 = buildSystemPrompt({ modelId: "x", toolSummaries: "- a:b" });
    expect(p2).toContain("(无)");
  });

  const MEM = "/h/.dao/projects/-x/memory";
  it("记忆段包含目录与索引", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", memoryDir: MEM, memoryIndex: "- [A](a.md) — hook" });
    expect(p).toContain("`" + MEM + "`");
    expect(p).toContain("- [A](a.md) — hook");
    expect(p).toContain("type: user | feedback | project | reference");
    expect(p).toContain("用 `rm <文件绝对路径>` 删掉对应文件");
    expect(p).not.toMatch(/\{[a-z_]+\}/);
  });

  it("空索引显示 (暂无)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", memoryDir: MEM, memoryIndex: "" });
    expect(p).toContain("(暂无)");
  });

  it("索引截断提示", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", memoryDir: MEM, memoryIndex: "- x", memoryIndexTruncated: true });
    expect(p).toContain(`(索引过长已截断,完整内容见 ${MEM}/MEMORY.md)`);
  });

  it("无 memoryDir 不出现记忆段", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b" });
    expect(p).not.toContain("# 记忆\n");
    expect(p).not.toContain("MEMORY.md");
  });

  it("旧记忆机制内容已删,/skillify 建议仍在", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", memoryDir: MEM, memoryIndex: "" });
    for (const s of ["MemoryWrite", "MemoryRead", "捕获经验", "[反思]"]) expect(p).not.toContain(s);
    expect(p).toContain("/skillify");
  });

  it("injects env snapshot when provided", () => {
    const p = buildSystemPrompt({
      modelId: "m",
      toolSummaries: "- a:b",
      envSnapshot: "- 可用语言/工具: node v20.0.0\n- Git 分支: master (干净)",
    });
    expect(p).toContain("可用语言/工具: node v20.0.0");
    expect(p).toContain("Git 分支: master (干净)");
  });

  it("renders no stray placeholder text when env snapshot is omitted", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b" });
    expect(p).not.toContain("{env_snapshot}");
  });

  it("interactive 省略/true → 不出现无人值守的会话特定指引", () => {
    const p1 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b" });
    const p2 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", interactive: true });
    expect(p1).not.toContain("AskUserQuestion 不会有人来回答");
    expect(p2).not.toContain("AskUserQuestion 不会有人来回答");
  });

  it("interactive: false → 注入会话特定指引,告知 AskUserQuestion 没人回答、按合理默认推进", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", interactive: false });
    expect(p).toContain("会话特定指引");
    expect(p).toContain("AskUserQuestion 不会有人来回答");
    expect(p).toContain("合理默认");
  });

  it("interactive: false → 强制要求开局先用 TodoWrite 拆子步骤(headless 没有中途纠偏机会)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", interactive: false });
    expect(p).toContain("第一步必须先调用 TodoWrite 把任务拆成具体子步骤");
  });

  it("interactive 省略/true → 不出现 headless 专属的 TodoWrite 强制要求(交互式让模型自己判断)", () => {
    const p1 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b" });
    const p2 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", interactive: true });
    expect(p1).not.toContain("第一步必须先调用 TodoWrite 把任务拆成具体子步骤");
    expect(p2).not.toContain("第一步必须先调用 TodoWrite 把任务拆成具体子步骤");
  });

  it("行动纪律区分'设计决定'与'行为预测':说'让我测试一下'却用文字模拟结果算破戒", () => {
    expect(prompt).toContain("描述一次运行不等于真的运行过");
    expect(prompt).toContain("让我测试/验证/检查一下");
  });

  it("行动纪律的'重复2-3次'算术/位置推导规则,zh 模板与 en 模板保持同步(此前 317b130 只改了 en)", () => {
    expect(prompt).toContain("已经重做了2-3次");
  });
});

describe("buildSystemPrompt (en)", () => {
  const prompt = buildSystemPrompt({
    modelId: "deepseek-v4-pro",
    toolSummaries: "- Read:Reads a text file\n- Write:Writes a file",
    lang: "en",
  });

  it("contains the identity line", () => {
    expect(prompt).toContain("interactive intelligent assistant");
  });

  it("injects the tool summaries", () => {
    expect(prompt).toContain("- Read:Reads a text file");
    expect(prompt).toContain("- Write:Writes a file");
  });

  it("uses English section headers", () => {
    expect(prompt).toContain("# Who You Are");
    expect(prompt).toContain("# Authority Hierarchy");
    expect(prompt).toContain("# Honesty");
    expect(prompt).toContain("# Project Instructions");
    expect(prompt).toContain("# Tools");
  });


  it("两个开关默认都关闭 → 整段 advisory/reflection reminders 都不出现", () => {
    expect(prompt).not.toContain("[审视者]");
    expect(prompt).not.toContain("[纠偏者]");
    expect(prompt).not.toContain("[反思]");
    expect(prompt).not.toContain("Advisory & Reflection Reminders");
  });

  it("reflectChallengerEnabled:true(单开)→ 提示词里补上审视者/纠偏者,不提 [反思]", () => {
    const p = buildSystemPrompt({
      modelId: "deepseek-v4-pro",
      toolSummaries: "- Read:Reads a text file",
      lang: "en",
      reflectChallengerEnabled: true,
    });
    expect(p).toContain("[审视者]");
    expect(p).toContain("[纠偏者]");
    expect(p).not.toContain("[反思]");
  });

  it("authority hierarchy item 4 has no parenthetical reference", () => {
    expect(prompt).not.toContain("see {project_instruction_files}");
    expect(prompt).not.toContain("{project_instruction_files}");
  });

  it("leaves no unfilled placeholders", () => {
    expect(prompt).not.toMatch(/\{[a-z_]+\}/);
  });

  it("defaults project instructions to (none) when omitted", () => {
    const p2 = buildSystemPrompt({ modelId: "x", toolSummaries: "- a:b", lang: "en" });
    expect(p2).toContain("(none)");
    // Should NOT have Chinese placeholder
    expect(p2).not.toContain("(无)");
  });

  const MEM = "/h/.dao/projects/-x/memory";
  it("memory section contains dir and index (en)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", memoryDir: MEM, memoryIndex: "- [A](a.md) — hook" });
    expect(p).toContain("`" + MEM + "`");
    expect(p).toContain("- [A](a.md) — hook");
    expect(p).toContain("MEMORY.md");
    expect(p).toContain("type: user | feedback | project | reference");
    expect(p).not.toContain("MemoryWrite");
    expect(p).not.toContain("MemoryRead");
    expect(p).toContain("/skillify");
  });

  it("shows (none yet) for empty index (en)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", memoryDir: MEM, memoryIndex: "" });
    expect(p).toContain("(none yet)");
  });

  it("truncation note (en)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", memoryDir: MEM, memoryIndex: "- x", memoryIndexTruncated: true });
    expect(p).toContain(`${MEM}/MEMORY.md`);
    expect(p).toMatch(/truncated/i);
  });

  it("no memoryDir → no memory section (en)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en" });
    expect(p).not.toContain("# Memory\n");
    expect(p).not.toContain("MEMORY.md");
  });

  it("defaults to zh when lang is omitted", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b" });
    expect(p).toContain("# 你是谁");
    expect(p).not.toContain("# Who You Are");
  });

  it("interactive: false → injects session-specific guidance about AskUserQuestion having no one to answer", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", interactive: false });
    expect(p).toContain("Session-Specific Guidance");
    expect(p).toContain("AskUserQuestion has no one to answer it");
    expect(p).toContain("reasonable default");
  });

  it("interactive: false → requires TodoWrite plan up front (no one available to redirect mid-course)", () => {
    const p = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", interactive: false });
    expect(p).toContain("the first step must be calling TodoWrite to break the task into concrete sub-steps");
  });

  it("interactive omitted/true → no headless-only TodoWrite requirement (interactive lets the model judge)", () => {
    const p1 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en" });
    const p2 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", interactive: true });
    expect(p1).not.toContain("the first step must be calling TodoWrite to break the task into concrete sub-steps");
    expect(p2).not.toContain("the first step must be calling TodoWrite to break the task into concrete sub-steps");
  });

  it("interactive 省略/true → no unattended-session guidance", () => {
    const p1 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en" });
    const p2 = buildSystemPrompt({ modelId: "m", toolSummaries: "- a:b", lang: "en", interactive: true });
    expect(p1).not.toContain("AskUserQuestion has no one to answer it");
    expect(p2).not.toContain("AskUserQuestion has no one to answer it");
  });

  it("Action Discipline distinguishes design decisions from behavior predictions: saying 'let me test' then narrating the result instead of calling a tool still breaks the rule", () => {
    expect(prompt).toContain("a described run is not a run");
    expect(prompt).toContain("let me test/verify/check this");
  });

  it("Write-first rule: code in reasoning must be written to disk via Write tool before fixing bugs", () => {
    expect(prompt).toContain("Write-first for new files");
    expect(prompt).toContain("infinitely more valuable than a perfect design");
    expect(prompt).toContain("Never delete and rewrite from scratch");
    expect(prompt).toContain('"Write it down" means calling the Write tool');
  });

  it("Hit-a-wall rule: 2 consecutive failures force categorically different approach", () => {
    expect(prompt).toContain("failed 2 consecutive times");
    expect(prompt).toContain("categorically different approach");
    expect(prompt).toContain("retrying a 3rd");
    expect(prompt).toContain("Don't confuse \"viable\"");
  });

  it("model self-identification: states the running model id and vision support (positive case)", () => {
    const p = buildSystemPrompt({ modelId: "glm-5.3-flash", toolSummaries: "- a:b", lang: "en" });
    expect(p).toContain("You are currently running as glm-5.3-flash");
    expect(p).toContain("This model supports image input");
    expect(p).not.toContain("does not support image input");
  });

  it("model self-identification: non-vision model gets the negative note, not the positive one", () => {
    const p = buildSystemPrompt({ modelId: "deepseek-v4-pro", toolSummaries: "- a:b", lang: "en" });
    expect(p).toContain("You are currently running as deepseek-v4-pro");
    expect(p).toContain("does not support image input");
    expect(p).not.toContain("This model supports image input");
  });
});

describe("LONG_TASK_DIRECTIVE", () => {
  it("zh directive starts with Chinese", () => {
    expect(LONG_TASK_DIRECTIVE).toContain("长任务自主模式");
  });

  it("en directive starts with English", () => {
    expect(LONG_TASK_DIRECTIVE_EN).toContain("Long-task autonomous mode");
  });
});

describe("后台等待口径", () => {
  for (const lang of ["zh", "en"] as const) {
    const prompt = buildSystemPrompt({ modelId: "m", toolSummaries: "", lang, interactive: true });
    it(`${lang}:不再提 TaskWait,统一为结束回合等结果送达`, () => {
      expect(prompt).not.toContain("TaskWait");
      expect(prompt).toContain(lang === "zh" ? "一句话说明状态后结束回合" : "give a one-line status, then end your turn");
    });
  }
});
