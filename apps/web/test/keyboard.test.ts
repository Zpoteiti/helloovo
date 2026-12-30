import { describe, expect, it } from "vitest";
import { isComposing, isEnter } from "../src/lib/keyboard";

describe("keyboard actions", () => {
  it.each([
    ["Enter", false, 13, true],
    ["Enter", true, 13, false],
    ["Enter", false, 229, false],
    ["Process", true, 229, false],
    ["Tab", false, 9, false],
    ["Escape", false, 27, false],
  ] as const)("handles %s while composing=%s and keyCode=%d", (key, composing, keyCode, submit) => {
    const event = { key, nativeEvent: { isComposing: composing, keyCode } };
    expect(isEnter(event)).toBe(submit);
    expect(isComposing(event)).toBe(composing || keyCode === 229);
  });
});
