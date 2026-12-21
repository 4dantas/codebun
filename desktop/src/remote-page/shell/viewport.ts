import { useLayoutEffect, useRef } from "react";

export function useRemoteViewport() {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const element = frame.current;
    if (!viewport || !element) return;
    const fitToKeyboard = () => {
      if (viewport.scale !== 1 || viewport.height >= window.innerHeight) {
        element.style.removeProperty("--viewport-height");
        element.style.removeProperty("--viewport-top");
        return;
      }
      element.style.setProperty("--viewport-height", `${viewport.height}px`);
      element.style.setProperty("--viewport-top", `${viewport.offsetTop}px`);
    };
    fitToKeyboard();
    viewport.addEventListener("resize", fitToKeyboard);
    viewport.addEventListener("scroll", fitToKeyboard);
    return () => {
      viewport.removeEventListener("resize", fitToKeyboard);
      viewport.removeEventListener("scroll", fitToKeyboard);
    };
  }, []);
  return frame;
}
