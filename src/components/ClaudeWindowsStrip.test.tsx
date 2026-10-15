// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ClaudeWindowsStrip } from "./ClaudeWindowsStrip";
import { mockBackgroundWindows, mockClaudeWindows } from "../lib/bridge";
import type { WindowsMode } from "../lib/windows";

const now = 1_790_000_000;
// jsdom has no PointerEvent; MouseEvent carries the same screenX/screenY/button fields.
if (!("PointerEvent" in window)) (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = MouseEvent;
const base = (overrides: Partial<Parameters<typeof ClaudeWindowsStrip>[0]> = {}): Parameters<typeof ClaudeWindowsStrip>[0] => ({
  windows: mockClaudeWindows(now),
  machine: { unity: 1, codex: 2 },
  nowSeconds: now,
  language: "zh-CN" as const,
  mode: "dots" as WindowsMode,
  onModeChange: () => undefined,
  idleOpen: false,
  onIdleOpenChange: () => undefined,
  layout: { width: 124, height: 64, scrolls: false },
  onResize: () => undefined,
  onActivate: () => undefined,
  onDrag: () => undefined,
  ...overrides,
});

describe("ClaudeWindowsStrip", () => {
  afterEach(cleanup);

  it("Codex windows: tag in list rows, ringed dot and prefixed label in dots", () => {
    const codex = { tty: "ttys020", pid: 2, agent: "codex" as const, name: "不渡", state: "working" as const, since: null, background: 0, external: null, lastPrompt: null };
    const { container, rerender } = render(<ClaudeWindowsStrip {...base({ windows: [codex], mode: "list" })} />);
    expect(container.querySelector(".cw-row .cw-agent")?.textContent).toBe("Codex");
    rerender(<ClaudeWindowsStrip {...base({ windows: [codex], mode: "dots" })} />);
    const dot = container.querySelector(".cw-dot")!;
    expect(dot.className).toContain("cw-dot--codex");
    expect(dot.getAttribute("title")).toBe("Codex · 不渡 · 干活");
  });

  it("renders nothing with no windows", () => {
    const { container } = render(<ClaudeWindowsStrip {...base({ windows: [] })} />);
    expect(container.firstChild).toBeNull();
  });

  it("dots: one per window, most urgent first, background counts, hover spells it out, click activates", () => {
    const onActivate = vi.fn();
    const { container } = render(<ClaudeWindowsStrip {...base({ onActivate })} />);
    const dots = [...container.querySelectorAll<HTMLButtonElement>(".cw-dot")];
    expect(dots).toHaveLength(9);
    expect(dots[0].className).toContain("cw-dot-mark--needsYou");
    expect(dots[0].getAttribute("title")).toBe("战斗 · 等你 · 11分");
    expect(dots[2].className).toContain("cw-dot-mark--approval");
    expect(dots[3].className).toContain("cw-dot-mark--idle");
    expect(dots[4].className).toContain("cw-dot-mark--idle");
    expect(dots[5].className).toContain("cw-dot-mark--external");
    expect(dots[5].querySelector(".cw-dot-count")?.textContent).toBe("4");
    expect(dots[8].className).toContain("cw-dot-mark--working");
    expect(container.querySelector(".cw-caption")?.textContent).toBe("等你 2");
    expect(container.querySelector(".cw-machine")?.textContent).toBe("全机后台：Unity 1 · Codex 2");
    fireEvent.mouseEnter(dots[1]);
    expect(container.querySelector(".cw-caption")?.textContent).toBe("总装 · 等你 · 3分 · 后台 2");
    fireEvent.click(dots[1]);
    expect(onActivate).toHaveBeenCalledWith("ttys007");
    expect(container.querySelector(".cw-strip")?.getAttribute("data-hit-region")).toBe("true");
  });

  it("list: external tag, background pill, idle folds into one row that expands", () => {
    const onIdleOpenChange = vi.fn();
    const { container, rerender } = render(<ClaudeWindowsStrip {...base({ mode: "list", onIdleOpenChange })} />);
    const rows = container.querySelectorAll(".cw-row");
    expect(rows).toHaveLength(8);
    // Idle windows fold into one row, third in line: after 等你 and 要批准.
    expect(rows[0].textContent).toBe("战斗等你11分");
    expect(rows[3].className).toContain("cw-row--idle-group");
    expect(rows[4].textContent).toBe("夜巡出图14分后台 4");
    expect(rows[6].textContent).toBe("特效干活1小时后台 1");
    const group = container.querySelector<HTMLButtonElement>(".cw-row--idle-group")!;
    expect(group.textContent).toContain("空闲 2 个");
    fireEvent.click(group);
    expect(onIdleOpenChange).toHaveBeenCalledWith(true);
    rerender(<ClaudeWindowsStrip {...base({ mode: "list", idleOpen: true })} />);
    const opened = [...container.querySelectorAll(".cw-row")];
    expect(opened).toHaveLength(10);
    expect(opened[4].className).toContain("cw-row--idle");
    expect(opened[0].textContent).toBe("战斗等你11分");
  });

  it("background alerts: silent is amber, lost is a red ring, both sort first and count as 等你", () => {
    const windows = [...mockClaudeWindows(now), ...mockBackgroundWindows(now)];
    const { container, rerender } = render(<ClaudeWindowsStrip {...base({ windows })} />);
    const dots = [...container.querySelectorAll<HTMLButtonElement>(".cw-dot")];
    expect(dots).toHaveLength(13);
    expect(dots.slice(0, 4).map((dot) => /cw-dot-mark--(\w+)/.exec(dot.className)?.[1])).toEqual(["needsYou", "needsYou", "bgGone", "bgQuiet"]);
    expect(dots[2].getAttribute("title")).toBe("永夜 · 特效 · 后台断了 · 3分");
    expect(dots[3].getAttribute("title")).toBe("九幽 · 美术 · 后台没动静 · 18分 · 后台 2");
    expect(container.querySelector(".cw-caption")?.textContent).toBe("等你 4");
    rerender(<ClaudeWindowsStrip {...base({ windows, mode: "list" })} />);
    const rows = [...container.querySelectorAll(".cw-row")];
    expect(rows[2].className).toContain("cw-row--bgGone");
    expect(rows[2].querySelector(".cw-row-state")?.textContent).toBe("断了3分");
    expect(rows[3].className).toContain("cw-row--bgQuiet");
    expect(rows[3].querySelector(".cw-row-state")?.textContent).toBe("没动静18分");
    // A healthy background row shows its tag, as before.
    expect(rows.some((row) => row.querySelector(".cw-row-state")?.textContent?.startsWith("子代理"))).toBe(true);
  });

  it("the toggle switches modes and a message overrides the caption", () => {
    const onModeChange = vi.fn();
    const { container } = render(<ClaudeWindowsStrip {...base({ onModeChange, message: "需允许控制终端" })} />);
    fireEvent.click(container.querySelector(".cw-toggle")!);
    expect(onModeChange).toHaveBeenCalledWith("list");
    expect(container.querySelector(".cw-caption")?.textContent).toBe("需允许控制终端");
  });

  it("the corner handle resizes live, commits on release and double-click resets", () => {
    const onResize = vi.fn();
    const { container } = render(<ClaudeWindowsStrip {...base({ onResize, layout: { width: 124, height: 64, scrolls: false } })} />);
    const handle = container.querySelector(".cw-resize")!;
    fireEvent.pointerDown(handle, { button: 0, screenX: 100, screenY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { screenX: 160, screenY: 130, pointerId: 1 });
    expect(onResize).toHaveBeenLastCalledWith({ width: 184, height: 94 }, false);
    fireEvent.pointerUp(handle, { screenX: 160, screenY: 130, pointerId: 1 });
    expect(onResize).toHaveBeenLastCalledWith({ width: 184, height: 94 }, true);
    fireEvent.doubleClick(handle);
    expect(onResize).toHaveBeenLastCalledWith(null, true);
    const strip = container.querySelector<HTMLElement>(".cw-strip")!;
    expect(strip.style.width).toBe("124px");
  });
});
