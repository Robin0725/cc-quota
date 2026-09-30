import type { HitRegion } from "./bridge";

/**
 * Every drawn, clickable shape (`data-hit-region`) as a rounded rectangle in window coordinates.
 * The Rust click-through loop lets clicks outside all of these fall through the transparent
 * window. Values are rounded to half a point so re-renders that move nothing do not resend.
 */
export function collectHitRegions(root: ParentNode = document): HitRegion[] {
  const half = (value: number) => Math.round(value * 2) / 2;
  const regions: HitRegion[] = [];
  root.querySelectorAll<HTMLElement>("[data-hit-region]").forEach((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    // A scaled ancestor (the orb at 小/大) shrinks or grows the drawn corner with the box.
    const scale = element.offsetWidth > 0 ? rect.width / element.offsetWidth : 1;
    const radius = (Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0) * scale;
    regions.push({ x: half(rect.left), y: half(rect.top), width: half(rect.width), height: half(rect.height), radius: half(Math.min(radius, rect.width / 2, rect.height / 2)) });
  });
  return regions;
}
