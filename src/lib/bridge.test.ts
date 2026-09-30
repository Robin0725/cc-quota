import { describe, expect, it } from "vitest";
import { calculateCompactWidgetAnchor, calculateExpandedWidgetLayout, resolveCompactAnchor } from "./bridge";

describe("floating widget placement", () => {
  it("opens down and to the right when the orb has room on both sides", () => {
    // Mid-screen, so neither direction is forced: this is the case that pins the default.
    const layout = calculateExpandedWidgetLayout(
      { x: 400, y: 60, width: 100, height: 100 },
      { x: 0, y: 24, width: 1200, height: 876 },
    );

    expect(layout.position).toEqual({ x: 400, y: 60 });
    expect(layout.placement).toEqual({ vertical: "below", horizontal: "right" });
  });

  it("keeps the trigger anchored and opens the detail panel below it", () => {
    const layout = calculateExpandedWidgetLayout(
      { x: 900, y: 60, width: 100, height: 100 },
      { x: 0, y: 24, width: 1200, height: 876 },
    );

    expect(layout).toEqual({
      position: { x: 680, y: 60 },
      size: { width: 320, height: 430 },
      placement: { vertical: "below", horizontal: "left" },
    });
  });

  it("flips the detail panel above only when there is not enough room below", () => {
    const layout = calculateExpandedWidgetLayout(
      { x: 900, y: 750, width: 100, height: 100 },
      { x: 0, y: 24, width: 1200, height: 876 },
    );

    expect(layout.position).toEqual({ x: 680, y: 420 });
    expect(layout.placement).toEqual({ vertical: "above", horizontal: "left" });
  });

  it("opens to the right without moving a trigger near the left edge", () => {
    const layout = calculateExpandedWidgetLayout(
      { x: 8, y: 60, width: 100, height: 100 },
      { x: 0, y: 24, width: 1200, height: 876 },
    );

    expect(layout.position.x).toBe(8);
    expect(layout.placement.horizontal).toBe("right");
  });

  it("returns the orb to its pre-expand spot when the panel had to be pushed on-screen", () => {
    // A work area too short for the 430pt panel: expanding shifts the window up, and the
    // geometric anchor alone would leave the orb stranded at the shifted position.
    const work = { x: 0, y: 24, width: 1200, height: 400 };
    const orb = { x: 400, y: 100, width: 100, height: 100 };
    const layout = calculateExpandedWidgetLayout(orb, work);
    expect(layout.position.y).toBe(32);

    const restore = { expandedOrigin: layout.position, compactAnchor: { x: orb.x, y: orb.y } };
    expect(resolveCompactAnchor(layout.position, layout.placement, restore)).toEqual({ x: 400, y: 100 });
    expect(calculateCompactWidgetAnchor(layout.position, layout.placement)).toEqual({ x: 400, y: 32 });
  });

  it("ignores the remembered spot once the expanded window has been dragged", () => {
    const restore = { expandedOrigin: { x: 400, y: 32 }, compactAnchor: { x: 400, y: 100 } };
    const dragged = { x: 700, y: 200 };

    expect(resolveCompactAnchor(dragged, { vertical: "below", horizontal: "right" }, restore)).toEqual(dragged);
  });

  it("falls back to geometry when nothing was remembered", () => {
    expect(resolveCompactAnchor({ x: 700, y: 150 }, { vertical: "below", horizontal: "left" }, null))
      .toEqual({ x: 920, y: 150 });
  });

  it("restores the compact anchor from the expanded window's current position", () => {
    expect(calculateCompactWidgetAnchor(
      { x: 700, y: 150 },
      { vertical: "below", horizontal: "left" },
    )).toEqual({ x: 920, y: 150 });
    expect(calculateCompactWidgetAnchor(
      { x: 50, y: 200 },
      { vertical: "above", horizontal: "right" },
    )).toEqual({ x: 50, y: 530 });
  });
});

describe("panel height follows the this-Mac card", () => {
  it("grows the window and keeps an upward panel's orb anchored", () => {
    const work = { x: 0, y: 24, width: 1200, height: 876 };
    const below = calculateExpandedWidgetLayout({ x: 400, y: 60, width: 100, height: 100 }, work, 433);
    expect(below.size).toEqual({ width: 320, height: 543 });
    expect(below.position).toEqual({ x: 400, y: 60 });

    const above = calculateExpandedWidgetLayout({ x: 400, y: 750, width: 100, height: 100 }, work, 433);
    expect(above.placement.vertical).toBe("above");
    expect(above.position.y).toBe(750 - 433 - 10);
    expect(calculateCompactWidgetAnchor(above.position, above.placement, 433)).toEqual({ x: 400, y: 750 });
  });

  it("never lets the taller window run off the bottom of the screen", () => {
    const work = { x: 0, y: 24, width: 1200, height: 876 };
    const layout = calculateExpandedWidgetLayout({ x: 400, y: 380, width: 100, height: 100 }, work, 433);
    expect(layout.position.y + layout.size.height).toBeLessThanOrEqual(work.y + work.height - 8);
    expect(layout.position.y).toBeGreaterThanOrEqual(work.y + 8);
  });
});

describe("edge sidebar width", () => {
  it("clamps to 220–520 and survives garbage", async () => {
    const { clampEdgeWidth } = await import("./bridge");
    expect(clampEdgeWidth(100)).toBe(220);
    expect(clampEdgeWidth(9000)).toBe(520);
    expect(clampEdgeWidth(333.4)).toBe(333);
    expect(clampEdgeWidth(Number.NaN)).toBe(320);
  });
});
