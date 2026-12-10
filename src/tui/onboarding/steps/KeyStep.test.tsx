import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "ink-testing-library";
import { KeyStep } from "./KeyStep.js";
import { setLang } from "../../../i18n/i18n.js";

const ENTER = "\r";
const delay = (ms = 30) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => setLang("en"));

describe("KeyStep", () => {
  it("submits the original key and masks it on screen", async () => {
    const onSubmit = vi.fn(async () => {});
    const { stdin, lastFrame } = render(
      <KeyStep bg="dark" provider="deepseek" onSubmit={onSubmit} onAbort={vi.fn()} />,
    );
    expect(lastFrame()).toContain("platform.deepseek.com");
    stdin.write("sk-abc"); await delay();
    expect(lastFrame()).toContain("••••••");
    expect(lastFrame()).not.toContain("sk-abc");
    stdin.write(ENTER); await delay(50);
    expect(onSubmit).toHaveBeenCalledWith("sk-abc");
  });
  it("gates input after success: second Enter does not re-validate/re-onDone", async () => {
    const onSubmit = vi.fn(async () => {});
    const { stdin, lastFrame } = render(
      <KeyStep bg="dark" provider="deepseek" onSubmit={onSubmit} onAbort={vi.fn()} />,
    );
    stdin.write("sk-abc"); await delay();
    stdin.write(ENTER); await delay(50);                 // 成功 → busy 保持
    stdin.write(ENTER); await delay(50);                 // 二次回车应被 busy 闸住
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain("Validating");          // 成功后仍停在校验态(busy 未清)
  });
  it("shows a validation error and permits another submission", async () => {
    const onSubmit = vi.fn(async () => "invalid");
    const { stdin, lastFrame } = render(
      <KeyStep bg="dark" provider="deepseek" onSubmit={onSubmit} onAbort={vi.fn()} />,
    );
    stdin.write("sk-bad"); await delay(); stdin.write(ENTER); await delay(50);
    expect(lastFrame()).toContain("invalid");
    stdin.write(ENTER); await delay();
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
  it("empty Enter aborts", async () => {
    const onSubmit = vi.fn(); const onAbort = vi.fn();
    const { stdin } = render(
      <KeyStep bg="dark" provider="deepseek" onSubmit={onSubmit} onAbort={onAbort} />,
    );
    stdin.write(ENTER); await delay();
    expect(onAbort).toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
