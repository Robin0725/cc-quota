// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexSessions, CODEX_SESSIONS_POLL_MS } from "./CodexSessions";
import { fetchCodexSessions } from "../lib/bridge";
import type { CodexSessionsReport } from "../types";

vi.mock("../lib/bridge", () => ({ fetchCodexSessions: vi.fn() }));
const fetchMock = vi.mocked(fetchCodexSessions);
const now = 1_790_000_000;
const data: CodexSessionsReport = {
  status: "ok", updatedAt: now - 60, message: null,
  sessions: [
    { id: "first-abc123", name: "工具间", cwd: "/tmp/a", state: "working", since: now - 90, lastPrompt: "修复侧栏", jobs: [{ kind: "子代理", name: "前端", state: "working" }], detailsAvailable: true },
    { id: "second-def456", name: "工具间", cwd: "/tmp/b", state: "needsYou", since: now - 120, lastPrompt: null, jobs: [], detailsAvailable: false },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("CodexSessions", () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); fetchMock.mockReset(); });

  it("uses preview data, shows live job count and duplicate names, and offers no session switch button", () => {
    const { container } = render(<CodexSessions active language="zh-CN" preview={data} nowSeconds={now} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Codex 会话")).toBeTruthy();
    expect(container.querySelectorAll(".ep-codex-row")).toHaveLength(2);
    expect(container.querySelector(".ep-codex-jobs-count")?.textContent).toContain("1");
    expect(container.querySelectorAll(".ep-codex-line strong")[0].textContent).toBe("工具间 · def456");
    expect(container.querySelectorAll(".ep-codex-line strong")[1].textContent).toBe("工具间 · abc123");
    expect(container.querySelectorAll(".ep-codex-row button")).toHaveLength(0);
    expect(screen.getByText("指令与任务详情暂不可用")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Codex 会话/ }));
    expect(container.querySelectorAll(".ep-codex-row")).toHaveLength(0);
  });

  it("shows partial data time and English labels", () => {
    const { container } = render(<CodexSessions active language="en" preview={{ ...data, status: "partial" }} nowSeconds={now} />);
    expect(screen.getByText("Codex sessions")).toBeTruthy();
    expect(container.querySelector(".ep-codex-warning")?.textContent).toContain("Some session details unavailable");
    expect(container.querySelector(".ep-codex-warning")?.textContent).toContain("Data 1m ago");
    expect(container.querySelector(".ep-codex-warning")?.textContent).not.toContain("Old data");
    expect(container.querySelector(".ep-codex-jobs")?.textContent).toContain("Subagent");
  });

  it("keeps confirmed running subagents visible when turn details are unavailable", () => {
    const partial = { ...data, sessions: [{ ...data.sessions[0], detailsAvailable: false }] };
    const { container } = render(<CodexSessions active language="zh-CN" preview={partial} nowSeconds={now} />);
    expect(container.querySelector(".ep-codex-jobs")?.textContent).toContain("前端");
    expect(container.querySelector(".ep-codex-prompt")).toBeNull();
    expect(screen.getByText("指令与任务详情暂不可用")).toBeTruthy();
  });

  it("polls only while active, waits five seconds after completion, and retains stale data on failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const next = deferred<CodexSessionsReport>();
    fetchMock.mockReturnValueOnce(next.promise).mockRejectedValueOnce(new Error("offline"));
    const { container, rerender } = render(<CodexSessions active={false} language="zh-CN" />);
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<CodexSessions active language="zh-CN" />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(CODEX_SESSIONS_POLL_MS * 2); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { next.resolve(data); await next.promise; });
    expect(container.querySelectorAll(".ep-codex-row")).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(CODEX_SESSIONS_POLL_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll(".ep-codex-row")).toHaveLength(2);
    expect(container.querySelector(".ep-codex-warning")?.textContent).toContain("旧数据");
    expect(container.querySelector(".ep-codex-warning")?.textContent).toContain("数据");
    rerender(<CodexSessions active={false} language="zh-CN" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(CODEX_SESSIONS_POLL_MS * 2); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not update after unmount while a read is pending", async () => {
    const next = deferred<CodexSessionsReport>();
    fetchMock.mockReturnValue(next.promise);
    const { unmount } = render(<CodexSessions active language="zh-CN" />);
    unmount();
    await act(async () => { next.resolve(data); await next.promise; });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
