import type { ReactNode } from "react";
import { orbBoxSize, orbScale, type OrbSize } from "../lib/windows";

/**
 * The orb at 小/中/大. The orb and its badge are laid out at their one true size (a 100px box)
 * and drawn scaled, so the edge glow, dots and badge keep their hand-tuned geometry at every size.
 * Hit regions follow automatically: they are read from the scaled on-screen rectangles.
 */
export function OrbBox({ size, children }: { size: OrbSize; children: ReactNode }) {
  const box = orbBoxSize(size);
  const scale = orbScale(size);
  return (
    <div className="orb-box" style={{ width: `${box}px`, height: `${box}px` }}>
      <div className="orb-scale" style={scale === 1 ? undefined : { transform: `scale(${scale})` }}>{children}</div>
    </div>
  );
}
