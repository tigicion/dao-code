import { describe, it, expect } from "vitest";
import { askUserTool } from "./ask_user.js";
import type { ToolContext } from "./types.js";

type Meta = { header?: string; progress?: string; details?: (string | undefined)[] };

describe("AskUserQuestion tool", () => {
  it("只接受 questions;旧的简写 question/options 不再通过校验", () => {
    expect(askUserTool.schema.safeParse({ question: "x?", options: ["a", "b"] }).success).toBe(false);
    expect(askUserTool.schema.safeParse({ questions: [{ question: "x?" }] }).success).toBe(true);
  });

  it("没有选项的题走 ctx.ask 开放式输入", async () => {
    let asked = "";
    const out = await askUserTool.handler(
      { questions: [{ question: "which env?" }] },
      { workspaceRoot: "/tmp", ask: async (q) => { asked = q; return "prod"; } },
    );
    expect(asked).toBe("which env?");
    expect(out).toBe("prod");
  });

  it("空回答返回占位", async () => {
    const out = await askUserTool.handler(
      { questions: [{ question: "x?" }] },
      { workspaceRoot: "/tmp", ask: async () => "   " },
    );
    expect(out).toBe("(用户未回答)");
  });

  it("ask 未配置时报错", async () => {
    await expect(askUserTool.handler({ questions: [{ question: "x?" }] }, { workspaceRoot: "/tmp" })).rejects.toThrow(/ask 未配置/);
  });

  it("选项只把 label 交给选择器,description 走 meta.details;返回值只含 label", async () => {
    let gotOpts: string[] = [];
    let gotMeta: Meta | undefined;
    const ctx: ToolContext = {
      workspaceRoot: "/tmp",
      ask: async () => "不该走到这",
      askChoice: async (_q, opts, _multi, meta) => { gotOpts = opts; gotMeta = meta; return "OAuth"; },
    };
    const out = await askUserTool.handler(
      { questions: [{ question: "认证方式?", header: "Auth", options: [{ label: "OAuth", description: "第三方授权" }, { label: "API Key" }] }] },
      ctx,
    );
    expect(gotOpts).toEqual(["OAuth", "API Key"]);
    expect(gotMeta?.details).toEqual(["第三方授权", undefined]);
    expect(out).toBe("OAuth");
  });

  it("多题时 meta.progress 依次为 1/3、2/3、3/3,header 透传;单题不带进度", async () => {
    const metas: (Meta | undefined)[] = [];
    const ctx: ToolContext = {
      workspaceRoot: "/tmp",
      ask: async () => "x",
      askChoice: async (_q, opts, _m, meta) => { metas.push(meta); return opts[0]!; },
    };
    const two = [{ label: "a" }, { label: "b" }];
    await askUserTool.handler(
      { questions: [{ question: "q1", header: "H1", options: two }, { question: "q2", options: two }, { question: "q3", options: two }] },
      ctx,
    );
    expect(metas.map((m) => m?.progress)).toEqual(["1/3", "2/3", "3/3"]);
    expect(metas[0]?.header).toBe("H1");
    metas.length = 0;
    await askUserTool.handler({ questions: [{ question: "q", options: two }] }, ctx);
    expect(metas[0]?.progress).toBeUndefined();
  });

  it("无 askChoice(headless)时带选项的题退回 ctx.ask,问题里列出选项 label", async () => {
    let asked = "";
    const out = await askUserTool.handler(
      { questions: [{ question: "选哪个?", options: [{ label: "A", description: "甲" }, { label: "B" }] }] },
      { workspaceRoot: "/tmp", ask: async (q) => { asked = q; return "我自己写一个"; } },
    );
    expect(out).toBe("我自己写一个");
    expect(asked).toBe("选哪个?(选项:A / B)");
  });

  it("multiSelect 透传给选择器", async () => {
    let multi: boolean | undefined;
    await askUserTool.handler(
      { questions: [{ question: "选几个?", options: [{ label: "A" }, { label: "B" }], multiSelect: true }] },
      { workspaceRoot: "/tmp", ask: async () => "x", askChoice: async (_q, _o, m) => { multi = m; return "A, B"; } },
    );
    expect(multi).toBe(true);
  });

  it("declares auto approval", () => {
    expect(askUserTool.approval).toBe("auto");
    expect(askUserTool.name).toBe("AskUserQuestion");
  });

  it("asks multiple questions sequentially and joins results", async () => {
    const asked: string[] = [];
    const out = await askUserTool.handler(
      {
        questions: [
          { question: "用什么框架?", options: [{ label: "React" }, { label: "Vue" }] },
          { question: "用什么语言?", options: [{ label: "TypeScript" }, { label: "JavaScript" }] },
        ],
      },
      {
        workspaceRoot: "/tmp",
        ask: async () => "不该走到这",
        askChoice: async (q) => { asked.push(q); return q.includes("框架") ? "React" : "TypeScript"; },
      },
    );
    expect(asked).toEqual(["用什么框架?", "用什么语言?"]);
    expect(out).toBe("[1. 用什么框架?] React\n[2. 用什么语言?] TypeScript");
  });

  it("中间问题选'先讨论一下':已答的带标号返回,讨论项标注,后续问题标注未问且不再弹出", async () => {
    const asked: string[] = [];
    const discussValue = "我想先讨论一下,先别急着定方向。";
    const out = await askUserTool.handler(
      {
        questions: [
          { question: "用什么框架?", options: [{ label: "React" }, { label: "Vue" }] },
          { question: "用什么语言?", options: [{ label: "TypeScript" }, { label: "JavaScript" }] },
          { question: "用什么数据库?", options: [{ label: "Postgres" }, { label: "MySQL" }] },
        ],
      },
      {
        workspaceRoot: "/tmp",
        ask: async () => "不该走到这",
        askChoice: async (q) => {
          asked.push(q);
          return q.includes("语言") ? discussValue : "React";
        },
      },
    );
    expect(asked).toEqual(["用什么框架?", "用什么语言?"]);
    expect(out).toBe(
      "[1. 用什么框架?] React\n" +
      "[2. 用什么语言?] ⚠ 用户想先讨论一下,先别急着定方向。\n" +
      "[3. 用什么数据库?] (未问——用户要求先讨论)",
    );
  });
});
