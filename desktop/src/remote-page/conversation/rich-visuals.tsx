import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { useSnapshot } from "../host/store";
import styles from "./rich.module.css";

const MAX_FORMULA_LENGTH = 2048;
const MAX_EXPANSIONS = 128;
const MAX_DIAGRAM_LENGTH = 6000;
const MAX_DIAGRAM_LINES = 80;

export function Formula({ source, display }: { source: string; display: boolean }) {
  const container = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = container.current;
    if (!element || source.length > MAX_FORMULA_LENGTH) return;
    let current = true;
    void Promise.all([import("temml"), import("temml/dist/Temml-Local.css")])
      .then(([{ default: typesetter }]) => {
        if (!current) return;
        typesetter.render(source, element, {
          displayMode: display,
          throwOnError: true,
          trust: false,
          maxExpand: MAX_EXPANSIONS,
          maxSize: [20, 20],
        });
      })
      .catch(() => { if (current) element.textContent = source; });
    return () => { current = false; };
  }, [source, display]);
  return <span ref={container} className={display ? styles.equation : undefined}>{source}</span>;
}

export function Diagram({ source }: { source: string }) {
  const t = useT();
  const theme = useSnapshot((snapshot) => snapshot.themes?.active);
  const [drawing, setDrawing] = useState<{ source: string; url: string }>();
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = frame.current;
    if (!container || source.length > MAX_DIAGRAM_LENGTH || source.split("\n").length > MAX_DIAGRAM_LINES) return;
    let current = true;
    const { color, backgroundColor } = getComputedStyle(container);
    void import("beautiful-mermaid").then(({ renderMermaidSVG }) => {
      if (!current) return;
      const svg = renderMermaidSVG(source, { fg: color, bg: backgroundColor, transparent: true, font: "sans-serif" });
      setDrawing({ source, url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` });
    }).catch(() => { if (current) setDrawing(undefined); });
    return () => { current = false; };
  }, [source, theme]);
  return <div ref={frame} className={styles.diagram}>
    {drawing?.source === source && <img src={drawing.url} alt={t("rich.diagram")} />}
  </div>;
}
