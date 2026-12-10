import { useState } from "react";
import { useT } from "../i18n";
import { Button } from "../design";
import { Rich } from "./rich";

export function Fold({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const isLong = text.length > 320 || text.split("\n").length > 6;
  return (
    <div className={className}>
      <Rich
        text={text}
        className={isLong && !open ? "remote-clamp" : undefined}
      />
      {isLong && (
        <Button
          variant="ghost"
          size="sm"
          className="remote-more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {t(open ? "chat.showLess" : "chat.showMore")}
        </Button>
      )}
    </div>
  );
}
