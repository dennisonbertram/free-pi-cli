// Floating menu anchored to an element, positioned in viewport coordinates and
// kept inside the window.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface PopoverProps {
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  align?: "start" | "end";
}

export function Popover({ anchor, onClose, children, width = 300, align = "start" }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", top: 0, left: 0, width });

  useLayoutEffect(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    // CSS min-width can exceed the requested width, so clamp against the
    // measured box instead of the prop.
    const height = ref.current?.offsetHeight ?? 320;
    const boxWidth = Math.max(width, ref.current?.offsetWidth ?? width);
    const margin = 8;
    const below = rect.bottom + margin;
    const top = below + height > window.innerHeight - margin ? Math.max(margin, rect.top - height - margin) : below;
    const rawLeft = align === "end" ? rect.right - boxWidth : rect.left;
    const left = Math.min(Math.max(margin, rawLeft), window.innerWidth - boxWidth - margin);
    setStyle({ top, left, width, visibility: "visible" });
  }, [anchor, width, align]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || anchor.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anchor, onClose]);

  // Portaled: `position: fixed` inside a backdrop-filtered ancestor (the
  // topbar) resolves against that ancestor and paints under the transcript.
  return createPortal(
    <div className="menu" style={style} ref={ref} role="menu">
      {children}
    </div>,
    document.body,
  );
}
