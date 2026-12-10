import type { ReactNode } from "react";

export function Tile({ children }: { children: ReactNode }) {
  return <span className="remote-tile">{children}</span>;
}
