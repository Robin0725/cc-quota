// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { EdgePanel } from "./EdgePanel";
import { mockMachineStatus, mockMachineStatusAlert, mockBackgroundWindows, mockClaudeWindows, mockClaudeWindowsReport, mockProjectWindowsReport, mockProviderDescriptors, mockProviderSnapshots, mockQuotaExtras, mockGemini } from "../lib/bridge";

const now = 1_790_000_000;

const openMenu = (container: HTMLElement) => { fireEvent.click(container.querySelector(".ep-menu-toggle")!); };

describe("EdgePanel", () => {
  afterEach(cleanup);

  it("lists every window in urgency order with background, external detail and last instruction", () => {
    const { container } = render(<EdgePanel preview={{ report: { windows: mockClaudeWindows(now), machine: { unity: 1, codex: 2 } }, nowSeconds: now }} />);
    const counts = container.querySelector(".ep-counts")!;
    expect(counts.getAttribute("title")).toBe("终端 9 · 等你 2");
    expect([...counts.querySelectorAll(".ep-count")].map((item) => [item.className.replace("ep-count", "").trim(), item.textContent])).toEqual([["", "9"], ["ep-count--needsYou", "2"], ["ep-count--approval", "1"], ["ep-count--external", "2"], ["ep-count--working", "2"], ["ep-count--bg", "后台 3"]]);
    expect(counts.querySelector(".ep-count--bg")?.getAttribute("title")).toBe("全机后台：Unity 1 · Codex 2");
    const rows = [...container.querySelectorAll(".ep-row")];
    expect(rows).toHaveLength(9);
    expect(rows[0].querySelector("strong")?.textContent).toBe("战斗");
    expect(rows[2].querySelector("strong")?.textContent).toBe("宫殿");
    expect(rows[3].querySelector("strong")?.textContent).toBe("灵龟庄园");
    expect(rows[5].querySelector(".ep-state")?.textContent).toBe("后台·出图14分");
    expect(rows[5].querySelector(".ep-pill")?.textContent).toBe("后台 4");
    // Waiting-on-helper rows without a job list carry no second line; 等批准 rows keep theirs.
    expect(rows[5].querySelector(".ep-prompt")).toBeNull();
    expect(rows[2].querySelector(".ep-prompt")?.textContent).toBe("灰盒 V5 第三段跑一遍走查");
    expect(container.querySelector(".ep-footer")).toBeNull();
    expect(container.querySelector(".edge-panel")?.className).toContain("is-open");
  });

  it("ranks lost and silent background first, shows beads and the job list, and counts alerts as 等你", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-counts")?.getAttribute("title")).toBe("终端 13 · 等你 4");
    const rows = [...container.querySelectorAll(".ep-row")];
    const names = rows.map((row) => row.querySelector("strong")?.textContent);
    // 等你 (2, oldest first) → 后台断了 → 后台没动静 → 等批准 → 空闲 → 后台 → 干活
    expect(names.slice(0, 5)).toEqual(["战斗", "总装", "永夜 · 特效", "九幽 · 美术", "宫殿"]);
    const gone = rows[2];
    expect(gone.className).toContain("ep-row--gone");
    expect(gone.querySelector(".ep-state")?.textContent).toBe("后台断了3分");
    expect(gone.querySelector(".ep-aurora")).toBeNull();
    expect(gone.querySelector(".ep-beads i.bad")).not.toBeNull();
    expect(gone.querySelector(".ep-bglist")?.textContent).toBe("Codex 没了，没叫醒窗口");
    const stuck = rows[3];
    expect(stuck.className).toContain("ep-row--stuck");
    expect(stuck.querySelector(".ep-aurora")).toBeNull();
    expect(stuck.querySelector(".ep-state")?.textContent).toBe("后台没动静18分");
    expect(stuck.querySelectorAll(".ep-beads i")).toHaveLength(2);
    expect(stuck.querySelectorAll(".ep-beads i.warn")).toHaveLength(1);
    expect(stuck.querySelector(".ep-bglist .warn")?.textContent).toBe("子代理 18分没动");
    expect(stuck.getAttribute("title")).toBe("批量切图");
    const healthy = rows.find((row) => row.querySelector("strong")?.textContent === "僵尸列车 · 总装")!;
    expect(healthy.querySelector(".ep-aurora")).not.toBeNull();
    expect(healthy.querySelector(".ep-state")?.textContent).toBe("后台·子代理12分");
    expect(healthy.querySelectorAll(".ep-beads i")).toHaveLength(3);
    expect(healthy.querySelector(".ep-bglist")?.textContent).toBe("子代理×3最近 刚动过");
    expect(healthy.querySelector(".ep-prompt")).toBeNull();
    expect(healthy.getAttribute("title")).toBe("把三块贴图并行切好");
  });

  it("caps beads at four and spells out the rest", () => {
    const [base] = mockBackgroundWindows(now);
    const jobs = Array.from({ length: 6 }, (_, index) => ({ kind: "子代理" as const, since: now - 600, lastActive: now - index, health: "ok" as const }));
    const { container } = render(<EdgePanel preview={{ report: { windows: [{ ...base, jobs }], machine: { unity: 0, codex: 0 } }, nowSeconds: now }} />);
    expect(container.querySelectorAll(".ep-beads i")).toHaveLength(4);
    expect(container.querySelector(".ep-beads em")?.textContent).toBe("+2");
  });

  it("marks Codex windows with a small tag before the name", () => {
    const base = { pid: 1, since: null, background: 0, external: null, lastPrompt: null, state: "idle" as const };
    const report = { windows: [{ ...base, tty: "ttys001", name: "总装", agent: "claude" as const }, { ...base, tty: "ttys002", name: "不渡", agent: "codex" as const }], machine: { unity: 0, codex: 0 } };
    const { container } = render(<EdgePanel preview={{ report, nowSeconds: now }} />);
    const rows = [...container.querySelectorAll(".ep-row")];
    const tags = rows.map((row) => row.querySelector(".ep-agent")?.textContent ?? null);
    const names = rows.map((row) => row.querySelector("strong")?.textContent);
    expect(names).toEqual(["不渡", "总装"]);
    expect(tags).toEqual(["Codex", null]);
  });

  it("says so when no Claude window runs", () => {
    const { container } = render(<EdgePanel preview={{ report: { windows: [], machine: { unity: 0, codex: 0 } }, nowSeconds: now }} />);
    expect(container.querySelector(".ep-empty")?.textContent).toBe("没有在跑的 Claude 窗口");
    expect(container.querySelector(".ep-footer")).toBeNull();
  });
});

describe("EdgePanel sidebar controls", () => {
  afterEach(cleanup);

  it("shows the away switch at the top (under the page tabs) with the matching note, and toggles it", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, away: false }} />);
    const panel = container.querySelector(".edge-panel")!;
    const first = [...panel.children].find((child) => !child.classList.contains("ep-resize") && !child.classList.contains("ep-tabs"));
    expect(first?.className).toContain("ep-away");
    const options = [...container.querySelectorAll(".ep-away-option")];
    expect(options.map((item) => item.textContent)).toEqual(["在家", "外出"]);
    expect(options[0].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".ep-away-note")).toBeNull();
    fireEvent.click(options[1]);
    expect(options[1].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".ep-away-note")?.textContent).toBe("电脑不出声 · 手机推送 · 权限送手机");
  });

  it("switches between slide, pinned on top and ordinary window", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    openMenu(container);
    const button = container.querySelector(".ep-mode")!;
    expect(container.querySelectorAll(".ep-mode")).toHaveLength(1);
    expect(button.getAttribute("data-mode")).toBe("slide");
    expect(button.getAttribute("aria-label")).toBe("现在：滑出，点一下换成置顶");
    fireEvent.click(button);
    expect(container.querySelector(".ep-menu")).toBeNull();
    openMenu(container);
    expect(container.querySelector(".ep-mode")!.getAttribute("data-mode")).toBe("pin");
    expect(container.querySelector(".ep-mode")!.getAttribute("title")).toBe("现在：置顶，点一下换成普通窗口");
    expect(container.querySelector(".edge-panel")?.className).toContain("is-pinned");
    fireEvent.click(container.querySelector(".ep-mode")!);
    openMenu(container);
    expect(container.querySelector(".ep-mode")!.getAttribute("data-mode")).toBe("window");
    expect(container.querySelector(".ep-mode")!.getAttribute("aria-label")).toBe("现在：普通窗口，点一下换成滑出");
    fireEvent.click(container.querySelector(".ep-mode")!);
    openMenu(container);
    expect(container.querySelector(".ep-mode")!.getAttribute("data-mode")).toBe("slide");
    expect(container.querySelector(".edge-panel")?.className).not.toContain("is-pinned");
  });

  it("rows tint by how long they have run and show the amber time after an hour", () => {
    const base = { pid: 1, background: 0, external: null, lastPrompt: null };
    const report = { machine: { unity: 0, codex: 0 }, windows: [
      { ...base, tty: "a", name: "甲", state: "working" as const, since: now - 5 * 60 },
      { ...base, tty: "b", name: "乙", state: "needsYou" as const, since: now - 40 * 60 },
      { ...base, tty: "c", name: "丙", state: "external" as const, since: now - 150 * 60 },
      { ...base, tty: "d", name: "丁", state: "idle" as const, since: now - 150 * 60 },
    ] };
    const { container } = render(<EdgePanel preview={{ report, nowSeconds: now }} />);
    const byName = (name: string) => [...container.querySelectorAll<HTMLElement>(".ep-row")].find((row) => row.querySelector("strong")?.textContent === name)!;
    expect(byName("甲").className).not.toContain("tier");
    expect(byName("乙").className).toContain("ep-row--tier-2");
    expect(byName("丙").className).toContain("ep-row--tier-4");
    expect(byName("丁").className).not.toContain("tier");
    expect(byName("丁").querySelector(".ep-state b")).toBeNull();
    expect(byName("丙").querySelector(".ep-state b")?.textContent).toBe("2时30分");
    expect(byName("丙").querySelector(".ep-state b")?.className).toBe("ep-long");
    expect(byName("乙").querySelector(".ep-state b")?.className).toBe("");
  });

  it("＋ lists project lines, paused ones last, and closes after opening one", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    fireEvent.click(container.querySelector(".ep-launch-toggle")!);
    const names = Array.from(container.querySelectorAll(".ep-launch-name")).map((item) => item.firstChild?.textContent);
    expect(names).toEqual(["灵龟庄园", "总装", "皮影"]);
    expect(container.querySelectorAll(".ep-launch-row.is-paused")).toHaveLength(1);
    const codex = container.querySelectorAll(".ep-launch-row")[0].querySelectorAll("button")[1];
    fireEvent.click(codex);
    expect(container.querySelector(".ep-launch")).toBeNull();
    expect(container.querySelector(".ep-message")?.textContent).toBe("不渡·灵龟庄园（Codex） 开起来了");
  });

  it("sort toggle groups windows by project in 线表 order, 其他 last, and remembers the choice", () => {
    const base = { pid: 1, since: null, background: 0, external: null, lastPrompt: null };
    const report = { machine: { unity: 0, codex: 0 }, windows: [
      { ...base, tty: "t1", name: "散", state: "working" as const, since: now - 60, project: null },
      { ...base, tty: "t2", name: "乙", state: "working" as const, since: now - 60, project: "僵尸列车", projectRank: 1 },
      { ...base, tty: "t3", name: "甲", state: "idle" as const, project: "不渡", projectRank: 0 },
      { ...base, tty: "t4", name: "丙", state: "needsYou" as const, since: now - 60, project: "不渡", projectRank: 0 },
    ] };
    window.localStorage.clear();
    const { container, unmount } = render(<EdgePanel preview={{ report, nowSeconds: now }} />);
    expect(container.querySelectorAll(".ep-group")).toHaveLength(0);
    // By state (default): 等你, then idle, then work.
    expect([...container.querySelectorAll(".ep-row strong")].map((n) => n.textContent)).toEqual(["丙", "甲", "散", "乙"]);
    openMenu(container);
    fireEvent.click(container.querySelector(".ep-sort-toggle")!);
    const heads = [...container.querySelectorAll(".ep-group-head")].map((n) => n.textContent);
    expect(heads).toEqual(["不渡2", "僵尸列车1", "其他1"]);
    expect([...container.querySelectorAll(".ep-row strong")].map((n) => n.textContent)).toEqual(["丙", "甲", "乙", "散"]);
    expect(window.localStorage.getItem("cc-quota:windows-sort")).toBe("project");
    unmount();
    const again = render(<EdgePanel preview={{ report, nowSeconds: now }} />);
    expect(again.container.querySelectorAll(".ep-group")).toHaveLength(3);
    openMenu(again.container);
    fireEvent.click(again.container.querySelector(".ep-sort-toggle")!);
    expect(again.container.querySelectorAll(".ep-group")).toHaveLength(0);
    expect(window.localStorage.getItem("cc-quota:windows-sort")).toBe("state");
    window.localStorage.clear();
  });

  it("by project, each 总指挥台 heads its group raised with a crown; split windows on that line stay plain", () => {
    const { container } = render(<EdgePanel preview={{ report: mockProjectWindowsReport(now), nowSeconds: now, sort: "project" }} />);
    const firsts = [...container.querySelectorAll(".ep-group")].map((group) => group.querySelector(".ep-row"));
    expect(firsts.map((row) => row?.classList.contains("ep-row--lead"))).toEqual([false, true, true, false]);
    expect(container.querySelectorAll(".ep-row--lead")).toHaveLength(2);
    expect(container.querySelectorAll(".ep-row--lead .ep-lead-mark")).toHaveLength(2);
    expect([...container.querySelectorAll(".ep-group-head span")].map((n) => n.textContent)).toEqual(["僵尸列车", "自走棋", "小游戏工厂", "工具间"]);
  });

  it("text size steps by 10% between 80% and 160%", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-font")).toBeNull();
    openMenu(container);
    fireEvent.click(container.querySelector(".ep-font-toggle")!);
    const [smaller, larger] = Array.from(container.querySelectorAll<HTMLButtonElement>(".ep-font .ep-pin"));
    for (let i = 0; i < 10; i += 1) fireEvent.click(larger);
    expect(container.querySelector(".ep-font-value")?.textContent).toBe("160%");
    expect(larger.disabled).toBe(true);
    for (let i = 0; i < 10; i += 1) fireEvent.click(smaller);
    expect(container.querySelector(".ep-font-value")?.textContent).toBe("80%");
  });

  it("mirrors itself on the left screen edge", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, left: true }} />);
    expect(container.querySelector(".edge-panel")?.className).toContain("is-left");
  });

  it("has a width handle on the left edge", () => {
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
    expect(container.querySelector(".ep-resize")?.getAttribute("role")).toBe("separator");
  });

  it("lists every quota source with 5h / weekly countdowns, relay balances and subscription days", () => {
    const fixed = new Date();
    const quota = { snapshots: mockProviderSnapshots(), extras: mockQuotaExtras(fixed.getTime()), descriptors: mockProviderDescriptors(), now: fixed };
    const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, quota, quotaOpen: true }} />);
    const rows = [...container.querySelectorAll(".eq-row")];
    expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Codex", "Claude", "Kimi Code", "Claude 中转", "Codex 中转"]);
    const claudeLines = [...rows[1].querySelectorAll(".eq-barline")];
    expect(claudeLines.map((line) => line.querySelector("b")?.textContent)).toEqual(["94%", "86%"]);
    expect(claudeLines[0].querySelector("small")?.textContent).toMatch(/^1时5[23]分$/);
    expect(claudeLines[0].getAttribute("title")).toMatch(/^5h：1时5[23]分后（\d\d:\d\d）$/);
    expect(claudeLines[1].querySelector("small")?.textContent).toBe("4天12时");
    expect(claudeLines[0].querySelector(".eq-bar i")).not.toBeNull();
    // Calm subscriptions stay out of the rows; only a near or past end date shows a chip.
    expect(rows[1].querySelector(".sub-chip")).toBeNull();
    expect(rows[0].querySelector(".sub-chip")).toBeNull();
    expect(rows[1].querySelector(".eq-barline em")?.textContent).toBe("5h");
    expect(rows[3].querySelector(".eq-balance")?.textContent).toBe("$35.42");
    expect(rows[4].querySelector(".sub-chip")?.className).toContain("sub-chip--critical");
  });

  it("adds a Gemini row: estimated balance, month spend, red when low, dash with the reason when unknown", () => {
    const fixed = new Date();
    const render3 = (kind: "ok" | "low" | "unknown") => {
      const quota = { snapshots: mockProviderSnapshots(), extras: { ...mockQuotaExtras(fixed.getTime()), gemini: mockGemini(kind) }, descriptors: mockProviderDescriptors(), now: fixed };
      return render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, quota, quotaOpen: true }} />).container.querySelector(".eq-row--gemini") as HTMLElement;
    };
    const ok = render3("ok");
    expect(ok.querySelector("strong")?.textContent).toBe("Gemini");
    expect(ok.querySelector(".eq-balance")?.textContent).toBe("$7.82（估）");
    expect(ok.querySelector("small")?.textContent).toBe("本月 $2.18");
    expect(ok.querySelector(".eq-pct--critical")).toBeNull();
    cleanup();
    expect(render3("low").querySelector(".eq-balance")?.className).toContain("eq-pct--critical");
    cleanup();
    const unknown = render3("unknown");
    expect(unknown.querySelector(".eq-balance")?.textContent).toBe("—");
    expect(unknown.getAttribute("title")).toContain("没填充值总额");
  });

  it("hides an official source that cannot be read or is signed out, and shows it again once it reads; its date stays editable in the subscription list", () => {
    const fixed = new Date();
    const [codex, claude] = mockProviderSnapshots();
    const failed = { ...claude, shortWindow: null, weeklyWindow: null, status: "unavailable" as const, message: "HTTP 401" };
    const names = (snapshots: typeof mockProviderSnapshots extends () => infer R ? R : never) => {
      const quota = { snapshots, extras: mockQuotaExtras(fixed.getTime()), descriptors: mockProviderDescriptors(), now: fixed };
      const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now, quota, quotaOpen: true, subsOpen: true }} />);
      const rows = [...container.querySelectorAll(".ep-quota > .eq-row")].map((row) => row.querySelector("strong")?.textContent);
      const dates = [...container.querySelectorAll(".eq-subs .eq-row--provider strong")].map((n) => n.textContent);
      cleanup();
      return { rows, dates };
    };
    expect(names([codex, failed]).rows).toEqual(["Codex", "Claude 中转", "Codex 中转"]);
    expect(names([codex, failed]).dates).toContain("Claude");
    expect(names([codex, { ...claude, shortWindow: null, weeklyWindow: null, status: "signed_out" as const }]).rows).not.toContain("Claude");
    expect(names([codex, claude]).rows).toContain("Claude");
  });

  it("shows the 本机 row, expands Unity detail on click and flags tight memory", () => {
    const report = { windows: mockClaudeWindows(now), machine: { unity: 0, codex: 0 } };
    const { container } = render(<EdgePanel preview={{ report, nowSeconds: now, machine: mockMachineStatus(), machineOpen: false }} />);
    const head = container.querySelector(".ep-machine-head")!;
    expect(head.textContent).toContain("内存 62%");
    expect(head.textContent).toContain("硬盘 68G");
    expect(head.textContent).not.toContain("后台");
    expect(head.closest(".ep-away")).not.toBeNull();
    expect(container.querySelectorAll(".ep-machine-rows li")).toHaveLength(0);
    fireEvent.click(head);
    expect(container.querySelector(".ep-machine-sum")?.textContent).toBe("Unity 2");
    expect(container.querySelectorAll(".ep-machine-rows li")).toHaveLength(2);
    fireEvent.click(head);
    expect(container.querySelectorAll(".ep-machine-rows li")).toHaveLength(0);
    cleanup();
    const busy = render(<EdgePanel preview={{ report: { windows: mockClaudeWindows(now), machine: { unity: 1, codex: 2 } }, nowSeconds: now, machine: mockMachineStatus(), machineOpen: false }} />);
    expect(busy.container.querySelector(".ep-machine-head")?.textContent).not.toContain("后台");
    expect(busy.container.querySelector(".ep-header .ep-count--bg")?.textContent).toBe("后台 3");
    cleanup();
    const alert = render(<EdgePanel preview={{ report, nowSeconds: now, machine: mockMachineStatusAlert() }} />);
    expect(alert.container.querySelectorAll(".ep-machine-head .is-alert")).toHaveLength(2);
  });

  describe("butler section in 本机 detail", () => {
    const report = { windows: mockClaudeWindows(now), machine: { unity: 0, codex: 0 } };
    const base = { time: now - 600, mode: "列", cleanableG: 13.3, cleanedG: 0, freeAfterG: 28, topGrowth: [{ path: "~/.codex", growG: 2.1 }], alerts: [{ project: "永夜挽歌" }], reportPath: "/x/r.md", running: false };
    const show = (butler?: typeof base) =>
      render(<EdgePanel preview={{ report, nowSeconds: now, machine: mockMachineStatus(), machineOpen: true, butler }} />).container;

    it("dry run shows 可清, fastest growth, ticket and enabled buttons", () => {
      const c = show(base);
      const text = c.querySelector(".ep-butler")!.textContent!;
      expect(text).toContain("试运行（只列）");
      expect(text).toContain("可清 13.3 G");
      expect(text).toContain("剩余 28.0 G");
      expect(text).toContain("涨最快：.codex +2.1 G");
      expect(text).toContain("已给 永夜挽歌 发单");
      const buttons = c.querySelectorAll<HTMLButtonElement>(".ep-butler-btn");
      expect(buttons[0].textContent).toBe("现在清一轮");
      expect(buttons[0].disabled).toBe(false);
    });

    it("auto-clean mode shows 清了 and disables the button while running", () => {
      const c = show({ ...base, mode: "删", cleanedG: 8.2, running: true });
      const text = c.querySelector(".ep-butler")!.textContent!;
      expect(text).toContain("自动清");
      expect(text).toContain("清了 8.2 G");
      const first = c.querySelector<HTMLButtonElement>(".ep-butler-btn")!;
      expect(first.textContent).toBe("清理中…");
      expect(first.disabled).toBe(true);
    });

    it("turns amber after 26 hours", () => {
      const c = show({ ...base, time: now - 30 * 3600 });
      const head = c.querySelector(".ep-butler-head")!;
      expect(head.textContent).toBe("管家 30 小时没跑");
      expect(head.classList.contains("is-stale")).toBe(true);
    });

    it("renders nothing without butler data", () => {
      expect(show(undefined).querySelector(".ep-butler")).toBeNull();
    });
  });

  describe("toolbar ⋯ menu", () => {
    it("keeps only ＋ and ⋯ on the toolbar and opens sort, text size and mode inside the menu", () => {
      const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
      expect([...container.querySelectorAll(".ep-header > .ep-pin, .ep-header .ep-menu-toggle")].map((b) => b.className.split(" ").find((c) => c.endsWith("-toggle")))).toEqual(["ep-launch-toggle", "ep-menu-toggle"]);
      expect(container.querySelector(".ep-menu")).toBeNull();
      openMenu(container);
      const items = [...container.querySelectorAll(".ep-menu [role=menuitem]")];
      expect(items.map((item) => item.textContent)).toEqual(["按状态", "字号", "滑出"]);
      fireEvent.click(container.querySelector(".ep-font-toggle")!);
      expect(container.querySelector(".ep-menu")).toBeNull();
      expect(container.querySelector(".ep-font input[type=range]")).not.toBeNull();
    });

    it("closes on Esc and on a press outside", () => {
      const { container } = render(<EdgePanel preview={{ report: mockClaudeWindowsReport(now), nowSeconds: now }} />);
      openMenu(container);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(container.querySelector(".ep-menu")).toBeNull();
      openMenu(container);
      fireEvent.pointerDown(container.querySelector(".ep-rows")!);
      expect(container.querySelector(".ep-menu")).toBeNull();
    });
  });
});
