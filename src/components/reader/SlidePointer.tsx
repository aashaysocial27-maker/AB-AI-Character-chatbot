"use client";

import { useState } from "react";
import { MousePointer2 } from "lucide-react";

/** A box on a slide, as fractions of its width and height (top-left origin). */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * The teacher's pointer: a highlight box around the part of the slide being
 * explained, with a pointer at its corner. It glides from part to part, and
 * fades out (staying in place) when nothing is being pointed at.
 */
export function SlidePointer({ box, width, height }: { box: Box | null; width: number; height: number }) {
  // Keep the last box so the pointer fades out where it was instead of jumping.
  const [last, setLast] = useState<Box | null>(box);
  if (box && (!last || box.x0 !== last.x0 || box.y0 !== last.y0 || box.x1 !== last.x1 || box.y1 !== last.y1)) setLast(box);
  const b = box ?? last;
  if (!b || !width || !height) return null;

  const pad = 6;
  const left = Math.max(0, b.x0 * width - pad);
  const top = Math.max(0, b.y0 * height - pad);
  const w = Math.min(width - left, (b.x1 - b.x0) * width + pad * 2);
  const h = Math.min(height - top, (b.y1 - b.y0) * height + pad * 2);

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute z-10 transition-all duration-500 ease-out motion-reduce:transition-none"
      style={{ left, top, width: w, height: h, opacity: box ? 1 : 0 }}
    >
      <div className="absolute inset-0 rounded-lg border-2 border-[#6d4aff] bg-[#6d4aff]/10 shadow-[0_0_0_4px_rgb(109_74_255/0.15)]" />
      <MousePointer2
        className="slide-pointer absolute -bottom-4 -right-3 size-7 text-[#6d4aff] drop-shadow-[0_2px_3px_rgb(0_0_0/0.35)]"
        fill="currentColor"
        stroke="white"
        strokeWidth={1.5}
      />
    </div>
  );
}
