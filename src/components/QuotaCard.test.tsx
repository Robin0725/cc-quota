// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
// Read off disk so the assertions below inspect the real stylesheet: jsdom never applies it,
// so `getComputedStyle` would report nothing useful, and a `?raw` import is stubbed empty here.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderSnapshot } from "../types";
import { QuotaDetails, QuotaOrb, relaySectionHeight, RELAY_ROW_HEIGHT } from "./QuotaCard";
import { mockQuotaExtras, mockGemini } from "../lib/bridge";

if (!window.PointerEvent) {
  window.PointerEvent = MouseEvent as typeof PointerEvent;
}

const codex: ProviderSnapshot = {
  provider: "codex",
  displayName: "CODEX",
  plan: "PRO",
  shortWindow: { remainingPercent: 84, resetsAt: "2026-07-17T20:00:00Z", windowSeconds: 18_000 },
  weeklyWindow: { remainingPercent: 72, resetsAt: "2026-07-23T20:00:00Z", windowSeconds: 604_800 },
  resetCredits: 1,
  resetCreditExpiresAt: [],
  updatedAt: "2026-07-17T08:00:00Z",
  status: "ok",
  message: null,
};

const claude: ProviderSnapshot = {
  ...codex,
  provider: "claude",
  displayName: "CLAUDE",
  plan: "MAX",
  shortWindow: { ...codex.shortWindow!, remainingPercent: 61 },
  weeklyWindow: { ...codex.weeklyWindow!, remainingPercent: 53 },
};

// A third provider the components have never been told about, standing in for anything the Rust
// registry may add later.
const kimicode: ProviderSnapshot = {
  ...codex,
  provider: "kimicode",
  displayName: "KIMI CODE",
  plan: "INTERMEDIATE",
  shortWindow: { ...codex.shortWindow!, remainingPercent: 37 },
  weeklyWindow: { ...codex.weeklyWindow!, remainingPercent: 44 },
};

afterEach(cleanup);

describe("floating widget interactions", () => {
  it("treats a short press as expand instead of drag", () => {
    const onToggleExpanded = vi.fn();
    const onDrag = vi.fn();
    render(<QuotaOrb snapshot={codex} onDrag={onDrag} onHover={() => undefined} onToggleExpanded={onToggleExpanded} />);

    const widget = screen.getByRole("button", { name: /点击展开详情/ });
    fireEvent.pointerDown(widget, { button: 0, buttons: 1, screenX: 20, screenY: 20 });
    fireEvent.pointerUp(widget, { button: 0, screenX: 20, screenY: 20 });

    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
    expect(onDrag).not.toHaveBeenCalled();
  });

  it("starts dragging after movement and does not expand", () => {
    const onToggleExpanded = vi.fn();
    const onDrag = vi.fn();
    render(<QuotaOrb snapshot={codex} onDrag={onDrag} onHover={() => undefined} onToggleExpanded={onToggleExpanded} />);

    const widget = screen.getByRole("button", { name: /点击展开详情/ });
    fireEvent.pointerDown(widget, { button: 0, buttons: 1, screenX: 20, screenY: 20 });
    fireEvent.pointerMove(widget, { buttons: 1, screenX: 28, screenY: 20 });
    fireEvent.pointerUp(widget, { button: 0, screenX: 28, screenY: 20 });

    expect(onDrag).toHaveBeenCalledTimes(1);
    expect(onToggleExpanded).not.toHaveBeenCalled();
  });

  it("dims again after every hover, not just the first one", () => {
    vi.useFakeTimers();
    try {
      render(<QuotaOrb snapshot={codex} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
      const widget = screen.getByRole("button", { name: /点击展开详情/ });

      act(() => { vi.advanceTimersByTime(2200); });
      expect(widget.className).toContain("quota-orb--idle");

      fireEvent.mouseEnter(widget);
      expect(widget.className).not.toContain("quota-orb--idle");

      fireEvent.mouseLeave(widget);
      act(() => { vi.advanceTimersByTime(2200); });
      expect(widget.className).toContain("quota-orb--idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flags a nearly exhausted quota without relying on the provider colour", () => {
    const critical: ProviderSnapshot = { ...codex, shortWindow: { ...codex.shortWindow!, remainingPercent: 4 } };
    const { container } = render(<QuotaOrb snapshot={critical} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector(".quota-orb--tier-critical")).toBeTruthy();
  });

  it("lights one dot per remaining hour of the 5-hour window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T17:30:00Z")); // 2.5h before the 20:00Z reset
    try {
      const { container } = render(<QuotaOrb snapshot={codex} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);

      expect(container.querySelectorAll(".orb-dots i")).toHaveLength(5);
      expect(container.querySelectorAll(".orb-dots i.is-lit")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the weekly figure as a hover readout only, with no rail of its own", () => {
    const { container } = render(<QuotaOrb snapshot={codex} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector(".orb-weekly-edge")).toBeNull();
    expect(container.querySelector(".orb-weekly-readout")?.textContent).toBe("周 72%");
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain("周额度 72%");
  });

  it("glows the left edge for memory and the right for disk, with real numbers in the label", () => {
    const machine = { memoryUsedPercent: 85, disk: { freeBytes: 20e9, totalBytes: 460e9 }, unity: [] };
    const { container } = render(<QuotaOrb snapshot={codex} machine={machine} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);

    const left = container.querySelector<HTMLElement>('.orb-glow[data-side="memory"]')!;
    const right = container.querySelector<HTMLElement>('.orb-glow[data-side="disk"]')!;
    expect(left.className).toContain("orb-glow--left");
    expect(left.className).toContain("orb-glow--orange");
    expect(right.className).toContain("orb-glow--right");
    expect(right.className).toContain("orb-glow--orange");
    expect(left.style.getPropertyValue("--k")).toBe("0.5");
    expect(container.querySelectorAll(".orb-dot")).toHaveLength(2);
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain("内存 85% · 硬盘剩 20 G");
  });

  it("draws nothing when calm or without data, and pulses only at 98 and above", () => {
    const calm = { memoryUsedPercent: 46, disk: { freeBytes: 61e9, totalBytes: 460e9 }, unity: [] };
    const { container, rerender } = render(<QuotaOrb snapshot={codex} machine={calm} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector(".orb-glow, .orb-dot")).toBeNull();

    const critical = { memoryUsedPercent: 99, disk: { freeBytes: 12e9, totalBytes: 460e9 }, unity: [] };
    rerender(<QuotaOrb snapshot={codex} machine={critical} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector('[data-side="memory"]')?.className).toContain("orb-glow--pulse");
    expect(container.querySelector('[data-side="disk"]')?.className).not.toContain("orb-glow--pulse");
    expect(container.querySelector('[data-side="disk"]')?.className).toContain("orb-glow--red");

    rerender(<QuotaOrb snapshot={codex} machine={null} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector(".orb-glow, .orb-dot")).toBeNull();
  });

  it("omits the countdown when only a weekly window is available", () => {
    const weeklyOnly: ProviderSnapshot = { ...codex, shortWindow: null };
    const { container } = render(<QuotaOrb snapshot={weeklyOnly} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector(".orb-dots")).toBeNull();
    expect(container.querySelector(".orb-weekly-readout")?.textContent).toBe("周 72%");
  });

  it("shows a per-model bucket under the provider it belongs to", () => {
    const withFable: ProviderSnapshot = {
      ...claude,
      scopedWindows: [{ label: "Fable", remainingPercent: 75, resetsAt: "2026-07-21T03:00:00Z" }],
    };
    render(<QuotaDetails snapshots={[codex, withFable]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(screen.getByText("Fable")).toBeTruthy();
    expect(screen.getByText("75%")).toBeTruthy();
  });

  // The countdown occupies the slot that used to name the window, so a card that shows only the
  // name again is the regression to catch: the time left is the whole point of the row.
  it("puts the countdown beside the percentage, not the window's name", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T17:30:00Z")); // 2h30m before the 20:00Z short reset
    try {
      const { container } = render(<QuotaDetails snapshots={[codex]} onDrag={() => undefined} onToggleExpanded={() => undefined} language="en" />);
      const primary = container.querySelector(".detail-primary > span");

      expect(primary?.textContent).toMatch(/^5h: in 2h 30m \(\d\d:\d\d\)$/);
    } finally {
      vi.useRealTimers();
    }
  });

  // A weekly-only provider reads its countdown off the weekly window; nothing else on the card
  // carries that instant, so losing it here would leave the reset time unreachable.
  it("counts down the weekly window when that is all the provider reports", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-21T20:00:00Z")); // 2 days before the weekly 07-23T20:00Z reset
    try {
      const weeklyOnly: ProviderSnapshot = { ...codex, shortWindow: null };
      const { container } = render(<QuotaDetails snapshots={[weeklyOnly]} onDrag={() => undefined} onToggleExpanded={() => undefined} language="en" />);

      expect(container.querySelector(".detail-primary > span")?.textContent).toMatch(/^Week: in 2d 0h \(\w{3}\)$/);
    } finally {
      vi.useRealTimers();
    }
  });

  // The weekly window resets days away from the short one, so its own instant is not something a
  // reader could work out from the countdown above it.
  it("gives the weekly figure its own countdown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-21T20:00:00Z")); // 2 days before the weekly 07-23T20:00Z reset
    try {
      const { container } = render(<QuotaDetails snapshots={[codex]} onDrag={() => undefined} onToggleExpanded={() => undefined} language="en" />);

      expect(container.querySelector(".detail-meta span")?.textContent).toMatch(/^Week: in 2d 0h \(\w{3}\) · 72%$/);
    } finally {
      vi.useRealTimers();
    }
  });

  // Printing the same percentage twice on one card is what this guards against: a weekly-only
  // provider drives the big number with its weekly window, so the row below has nothing to add.
  it("drops the weekly row when the weekly window already drives the card", () => {
    const weeklyOnly: ProviderSnapshot = { ...codex, shortWindow: null };
    const { container } = render(<QuotaDetails snapshots={[weeklyOnly]} onDrag={() => undefined} onToggleExpanded={() => undefined} language="en" />);

    expect(container.querySelector(".detail-meta")).toBeNull();
    expect(container.querySelector(".detail-footer")).toBeNull();
    expect(container.querySelector(".detail-weekly-edge")?.getAttribute("aria-valuenow")).toBe("72");
    expect(container.textContent?.match(/72%/g) ?? []).toHaveLength(1);
  });

  it("turns each card's original rounded accent edge into a bottom-up weekly meter", () => {
    const { container } = render(<QuotaDetails snapshots={[codex, claude]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
    const rails = [...container.querySelectorAll<HTMLElement>(".detail-weekly-edge")];

    expect(rails.map((rail) => rail.getAttribute("aria-valuenow"))).toEqual(["72", "53"]);
    expect(rails.map((rail) => rail.querySelector<HTMLElement>("i")?.style.getPropertyValue("--weekly-hidden"))).toEqual(["28%", "47%"]);
  });

  it("keeps Claude and Kimi rails distinct when both weekly quotas are critical", () => {
    const weeklyCritical = [claude, kimicode].map((snapshot) => ({
      ...snapshot,
      weeklyWindow: { ...snapshot.weeklyWindow!, remainingPercent: 4 },
    }));
    const descriptors = {
      claude: { id: "claude", displayName: "Claude", abbreviation: "CL", accentHex: "#b85a3a" },
      kimicode: { id: "kimicode", displayName: "Kimi Code", abbreviation: "KM", accentHex: "#7c5cd6" },
    };
    const { container } = render(
      <QuotaDetails snapshots={weeklyCritical} descriptors={descriptors} onDrag={() => undefined} onToggleExpanded={() => undefined} />,
    );

    const cards = [...container.querySelectorAll<HTMLElement>(".detail-provider")];
    const rails = [...container.querySelectorAll<HTMLElement>(".detail-weekly-edge")];
    expect(cards.map((card) => card.style.getPropertyValue("--provider-accent"))).toEqual(["#b85a3a", "#7c5cd6"]);
    expect(rails.map((rail) => rail.className)).toEqual(["detail-weekly-edge", "detail-weekly-edge"]);
    expect(container.querySelector(".detail-progress--tier-healthy")).toBeTruthy();
  });

  it("keeps real 0% and 100% weekly readings distinct from missing data", () => {
    const zero: ProviderSnapshot = { ...codex, weeklyWindow: { ...codex.weeklyWindow!, remainingPercent: 0 } };
    const full: ProviderSnapshot = { ...claude, weeklyWindow: { ...claude.weeklyWindow!, remainingPercent: 100 } };
    const { container } = render(<QuotaDetails snapshots={[zero, full]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
    const rails = [...container.querySelectorAll<HTMLElement>(".detail-weekly-edge")];

    expect(rails.map((rail) => rail.getAttribute("aria-valuenow"))).toEqual(["0", "100"]);
    expect(rails.map((rail) => rail.querySelector<HTMLElement>("i")?.style.getPropertyValue("--weekly-hidden"))).toEqual(["100%", "0%"]);
    expect(rails.map((rail) => rail.className)).toEqual(["detail-weekly-edge", "detail-weekly-edge"]);
  });

  it("keeps the weekly rail on retained stale data and labels the card stale", () => {
    const stale: ProviderSnapshot = { ...codex, status: "stale" };
    const { container } = render(<QuotaDetails snapshots={[stale]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector(".detail-weekly-edge")?.getAttribute("aria-valuenow")).toBe("72");
    expect(container.querySelector(".detail-provider-heading > span")?.textContent).toContain("STALE");
  });

  it("shows nothing extra when the provider reports no per-model bucket", () => {
    const { container } = render(<QuotaDetails snapshots={[codex]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector(".detail-scoped")).toBeNull();
  });

  // Parameterised on purpose: the panel must render whatever the registry hands it, so the count
  // is data rather than a constant. The three-provider row is what a `slice(0, 2)` would silently
  // eat, which is exactly the bug this locks out.
  it.each([
    { label: "two providers", snapshots: [codex, claude], names: ["CODEX", "CLAUDE"], percents: ["84", "61"] },
    { label: "three providers", snapshots: [codex, claude, kimicode], names: ["CODEX", "CLAUDE", "KIMI CODE"], percents: ["84", "61", "37"] },
    { label: "one provider", snapshots: [codex], names: ["CODEX"], percents: ["84"] },
  ])("renders every provider the registry reports ($label)", ({ snapshots, names, percents }) => {
    render(<QuotaDetails snapshots={snapshots} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    for (const name of names) expect(screen.getByText(name)).toBeTruthy();
    expect([...document.querySelectorAll(".detail-progress")].map((item) => item.getAttribute("aria-valuenow"))).toEqual(percents);
    // The panel has no chrome of its own: collapsing is the orb's job, or Escape.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders every card when far more providers arrive than the panel can show at once", () => {
    const many = [codex, claude, kimicode, { ...kimicode, provider: "d", displayName: "D" }, { ...kimicode, provider: "e", displayName: "E" }];
    const { container } = render(<QuotaDetails snapshots={many} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelectorAll(".detail-provider")).toHaveLength(5);
  });

  // Regression: Claude's scoped `Fable` row is the last element in the card, so it was the first
  // thing a too-short row cut off. It rendered in the DOM the whole time — which is exactly why a
  // DOM-presence assertion alone cannot catch this class of bug.
  it("keeps a scoped bucket rendered under a three-provider layout", () => {
    const withFable: ProviderSnapshot = {
      ...claude,
      scopedWindows: [{ label: "Fable", remainingPercent: 25, resetsAt: "2026-07-21T03:00:00Z" }],
    };
    render(<QuotaDetails snapshots={[codex, withFable, kimicode]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(screen.getByText("Fable")).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
  });

  it("takes the orb's provider mark and accent colour from the descriptor", () => {
    const descriptors = { kimicode: { id: "kimicode", displayName: "Kimi Code", abbreviation: "KM", accentHex: "#7c5cd6" } };
    const { container } = render(
      <QuotaOrb snapshot={kimicode} descriptors={descriptors} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />,
    );

    expect(container.querySelector(".orb-source")?.textContent).toBe("KM5H");
    expect(container.querySelector<HTMLElement>(".quota-orb")?.style.getPropertyValue("--provider-accent")).toBe("#7c5cd6");
  });

  // The backdrop used to be a hardcoded blue+orange pair, which would have gone on advertising two
  // providers no matter how many were actually on screen.
  it.each([1, 2, 3])("tints the panel backdrop from the providers actually shown (%i)", (count) => {
    const all = [codex, claude, kimicode];
    const descriptors = {
      codex: { id: "codex", displayName: "Codex", abbreviation: "CX", accentHex: "#2f6fed" },
      claude: { id: "claude", displayName: "Claude", abbreviation: "CL", accentHex: "#b85a3a" },
      kimicode: { id: "kimicode", displayName: "Kimi Code", abbreviation: "KM", accentHex: "#7c5cd6" },
    };
    const { container } = render(
      <QuotaDetails snapshots={all.slice(0, count)} descriptors={descriptors} onDrag={() => undefined} onToggleExpanded={() => undefined} />,
    );

    const glow = container.querySelector<HTMLElement>(".details-glow")!.style.backgroundImage;
    expect(glow.match(/radial-gradient/g)).toHaveLength(count);
    for (const accent of all.slice(0, count).map((item) => descriptors[item.provider as keyof typeof descriptors].accentHex)) {
      expect(glow).toContain(accent);
    }
  });

  it("leaves the backdrop neutral before any descriptor has arrived", () => {
    const { container } = render(<QuotaDetails snapshots={[codex, claude]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);

    expect(container.querySelector<HTMLElement>(".details-glow")?.style.backgroundImage).toBe("");
  });

  /*
   * These assert on the stylesheet text rather than on rendered geometry, because jsdom performs
   * no layout: every height it reports is 0, so it can neither see a clipped row nor prove one is
   * impossible. The limitation is real — this cannot verify the panel *looks* right, only that the
   * specific style combination which made silent clipping possible has not come back.
   *
   * That combination was: a grid row allowed to shrink below its content (`minmax(0, 1fr)`) sitting
   * under a card that hides its overflow. Either alone is harmless; together they delete content
   * with no visual trace. A real layout check belongs in a browser-driven screenshot test.
   */
  describe("detail panel cannot silently clip card content", () => {
    const stylesheet = // Path is relative to the project root, where `npm test` runs.
      readFileSync("src/styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const declarationsFor = (selector: string) =>
      [...stylesheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter((rule) => rule[1].split(",").some((part: string) => part.trim() === selector))
        .map((rule) => rule[2])
        .join(" ");

    it("never lets a provider row shrink below the height of the card inside it", () => {
      const grid = declarationsFor(".details-providers");

      expect(grid).toMatch(/grid-auto-rows:\s*minmax\(\s*min-content/);
      expect(grid).not.toMatch(/grid-auto-rows:\s*minmax\(\s*0/);
    });

    it("keeps the glow inside the outer quarter of the orb", () => {
      const glow = stylesheet.slice(stylesheet.indexOf(".orb-glow {"), stylesheet.indexOf(".orb-glow--right"));
      expect(glow).toMatch(/calc\(8px \+ 6px \* var\(--k\) \+ 6px\)\)/); // 20px at v = 100, 25% of 80px
    });

    it("does not hide overflow on the card, so anything too tall stays visible", () => {
      expect(declarationsFor(".detail-provider")).not.toMatch(/overflow:\s*hidden/);
    });

    it("scrolls the list on overflow instead of at a hardcoded provider count", () => {
      expect(declarationsFor(".details-providers")).toMatch(/overflow-y:\s*auto/);
      // A count-keyed scroll class would be blind to how tall the cards actually are.
      expect(stylesheet).not.toContain("details-providers--scroll");
    });

    it("reveals the original 3px left-border rail from the bottom without scaling its corners", () => {
      for (const selector of [".detail-weekly-edge i"]) {
        const edge = declarationsFor(selector);
        expect(edge).toMatch(/border-left:\s*3px\s+solid\s+var\(--provider-accent/);
        expect(edge).toMatch(/inset:\s*-1px/);
        expect(edge).toMatch(/left:\s*-3px/);
        expect(edge).toMatch(/clip-path:\s*inset\(var\(--weekly-hidden\)\s+0\s+0\s+0\s+round\s+3px\)/);
        expect(edge).not.toMatch(/transform:\s*scale/);
        expect(edge).not.toMatch(/transition:[^;]*(height|width|all)/);
      }
      for (const selector of [".detail-weekly-edge"]) {
        const edge = declarationsFor(selector);
        expect(edge).toMatch(/border-left:\s*3px\s+solid/);
        expect(edge).toMatch(/border-radius:\s*inherit/);
        expect(edge).not.toMatch(/mask-composite/);
        expect(edge).not.toMatch(/calc\(100%\s*-\s*24px\)/);
      }
      expect(stylesheet).not.toMatch(/(?:orb|detail)-weekly-edge--tier-/);
    });
  });

  it("collapses the detail view with Escape", () => {
    const onToggleExpanded = vi.fn();
    render(<QuotaDetails snapshots={[codex, claude]} onDrag={() => undefined} onToggleExpanded={onToggleExpanded} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
  });
});

describe("this Mac status", () => {
  afterEach(cleanup);
  const machine = {
    memoryUsedPercent: 62,
    disk: { freeBytes: 68e9, totalBytes: 460e9 },
    unity: [
      { pid: 1, project: "不渡", kind: "build" as const, method: "BuildMac", elapsedSeconds: 720, memoryBytes: 3.1e9 },
    ],
  };

  it("shows the badge beside the orb only when given one", () => {
    const { container, rerender } = render(<QuotaOrb snapshot={codex} badge={{ label: "U1", alert: false, count: 1 }} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
    const badge = container.querySelector(".orb-badge");
    expect(badge?.textContent).toBe("U1");
    expect(badge?.className).not.toContain("orb-badge--alert");
    // Outside the orb so its rounded clip cannot cut the badge.
    expect(container.querySelector(".quota-orb .orb-badge")).toBeNull();
    rerender(<QuotaOrb snapshot={codex} badge={null} onDrag={() => undefined} onHover={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector(".orb-badge")).toBeNull();
  });

  it("renders the read-only machine card with no controls", () => {
    const { container } = render(<QuotaDetails snapshots={[codex]} machine={machine} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
    const card = container.querySelector(".detail-machine");
    expect(card?.textContent).toContain("62%");
    expect(card?.textContent).toContain("剩 68 GB");
    expect(card?.textContent).toContain("Unity × 1");
    expect(card?.textContent).toContain("不渡 · 打包「BuildMac」");
    expect(card?.textContent).toContain("12 分 · 3.1 GB");
    expect(card?.querySelector("button")).toBeNull();
  });

  it("says when no Unity is running and omits the card when not requested", () => {
    const { container, rerender } = render(<QuotaDetails snapshots={[codex]} machine={{ ...machine, unity: [] }} language="en" onDrag={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector(".machine-unity-title")?.textContent).toBe("Unity: not running");
    rerender(<QuotaDetails snapshots={[codex]} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
    expect(container.querySelector(".detail-machine")).toBeNull();
  });

  describe("subscription and relays", () => {
    const fixedNow = new Date(2026, 9, 1, 14, 27);

    it("shows each card's subscription chip and a relay card with balances", () => {
      const extras = mockQuotaExtras(fixedNow.getTime());
      const claude: ProviderSnapshot = { ...codex, provider: "claude", displayName: "CLAUDE" };
      const { container } = render(<QuotaDetails snapshots={[codex, claude]} extras={extras} now={fixedNow} onSetExpiry={() => undefined} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
      const chips = [...container.querySelectorAll(".detail-provider .sub-chip")].map((item) => item.textContent);
      expect(chips).toEqual(["订阅：未设置", "订阅：剩23天"]);
      const relays = [...container.querySelectorAll(".detail-relay")];
      // Daily-capped relay: today's remaining plus when it refills; plain relay: its balance.
      expect(relays[0].querySelector("b")?.textContent).toBe("今日$35.42");
      expect(relays[0].querySelector("b")?.getAttribute("title")).toBe("每日上限 $300 · 今天19:27重置");
      expect(relays[1].querySelector("b")?.textContent).toBe("$459.32");
      // Relay dates come from the relay itself: tagged 自动, not clickable, red at ≤ 3 days.
      const codexRelayChip = relays[1].querySelector(".sub-chip");
      expect(codexRelayChip?.tagName).toBe("SPAN");
      expect(codexRelayChip?.textContent).toBe("订阅：剩2天自动");
      expect(codexRelayChip?.className).toContain("sub-chip--critical");
    });

    it("sets a manual date from the month picker, and clears it", () => {
      const extras = mockQuotaExtras(fixedNow.getTime());
      const saved: (string | null)[] = [];
      const claude: ProviderSnapshot = { ...codex, provider: "claude", displayName: "CLAUDE" };
      const { container } = render(<QuotaDetails snapshots={[claude]} extras={extras} now={fixedNow} onSetExpiry={(_, value) => saved.push(value)} onDrag={() => undefined} onToggleExpanded={() => undefined} />);
      fireEvent.click(container.querySelector("button.sub-chip")!);
      expect(container.querySelector(".sub-picker")).not.toBeNull();
      const day = [...container.querySelectorAll(".sub-picker-grid button")].find((item) => item.textContent === "20")!;
      fireEvent.click(day);
      expect(container.querySelector(".sub-picker")).toBeNull();
      const picked = new Date(saved[0]!);
      expect([picked.getMonth(), picked.getDate(), picked.getHours()]).toEqual([9, 20, 23]);
      fireEvent.click(container.querySelector("button.sub-chip")!);
      fireEvent.click(screen.getByText("清除"));
      expect(saved[1]).toBeNull();
    });

    it("sizes the relay card before render from the relay count", () => {
      expect(relaySectionHeight(null)).toBe(0);
      const extras = mockQuotaExtras(fixedNow.getTime());
      expect(relaySectionHeight(extras, fixedNow)).toBe(24 + 2 * RELAY_ROW_HEIGHT);
      expect(relaySectionHeight({ ...extras, gemini: mockGemini() }, fixedNow)).toBe(24 + 3 * RELAY_ROW_HEIGHT);
      expect(relaySectionHeight({ ...extras, relays: extras.relays.map((item) => ({ ...item, status: "not_configured" as const })) })).toBe(0);
    });
  });
});
