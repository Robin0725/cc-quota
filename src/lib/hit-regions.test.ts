// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { collectHitRegions } from "./hit-regions";

function shape(rect: { left: number; top: number; width: number; height: number }, radius: string) {
  const element = document.createElement("div");
  element.setAttribute("data-hit-region", "true");
  element.style.borderTopLeftRadius = radius;
  element.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON: () => rect }) as DOMRect;
  return element;
}

describe("hit regions", () => {
  it("reports drawn shapes with their radius, clamped to a pill, and skips empty ones", () => {
    const root = document.createElement("div");
    root.append(
      shape({ left: 10, top: 10, width: 80, height: 80 }, "28px"),
      shape({ left: 79.26, top: 3, width: 18, height: 15 }, "999px"),
      shape({ left: 0, top: 0, width: 0, height: 0 }, "0px"),
    );
    root.append(document.createElement("span"));
    expect(collectHitRegions(root)).toEqual([
      { x: 10, y: 10, width: 80, height: 80, radius: 28 },
      { x: 79.5, y: 3, width: 18, height: 15, radius: 7.5 },
    ]);
  });
});
