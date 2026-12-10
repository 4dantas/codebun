import type { ReactNode, SVGProps } from "react";

const ink = "var(--color-fg)";
const faint = "var(--color-line-strong)";
const amber = "var(--color-accent)";
const paper = "var(--color-raised)";

const round = (value: number) => +value.toFixed(1);
const slant = (y: number) => `translate(${round(y * 0.2493)} 0) skewX(-14)`;
const chevron = (x: number, y: number) => `M${x} ${y}l5 5l-5 5`;

function Art({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 240 160"
      fill="none"
      stroke="var(--color-muted)"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="block h-auto w-full"
    >
      {children}
    </svg>
  );
}

function Pill({
  x,
  y,
  w,
  h,
  ...rest
}: { x: number; y: number; w: number; h: number } & SVGProps<SVGRectElement>) {
  return (
    <rect
      x={x - w / 2}
      y={y - h / 2}
      width={w}
      height={h}
      rx={h / 2}
      transform={slant(y)}
      fill={paper}
      {...rest}
    />
  );
}

function Bun({ x, y, h }: { x: number; y: number; h: number }) {
  const slash = (dx: number) =>
    `M${round(x + dx + 0.12 * h)} ${round(y - 0.22 * h)}L${round(x + dx - 0.12 * h)} ${round(y + 0.22 * h)}`;
  return (
    <g stroke={amber}>
      <Pill x={x} y={y} w={1.9 * h} h={h} />
      <path d={slash(-0.27 * h) + slash(0) + slash(0.27 * h)} />
    </g>
  );
}

const Cursor = ({ x, y }: { x: number; y: number }) => (
  <rect x={x} y={y} width="6" height="11" rx="1" fill={ink} stroke="none" />
);

export function ConversationArt() {
  return (
    <Art>
      <Pill x={119} y={52} w={148} h={40} />
      <path d={chevron(71, 47)} stroke={ink} />
      <Cursor x={83} y={46.5} />
      <path d="M101 52h56" stroke={faint} strokeDasharray="1 5" />
      <path d="M79 100h30M67 110h44M87 120h22" stroke={faint} />
      <Bun x={159} y={110} h={38} />
    </Art>
  );
}

export function TasksArt() {
  return (
    <Art>
      <path d="M66 29h14M60 36h18M70 43h10" stroke={faint} />
      <path d="M120 48v56M52 104V84a8 8 0 0 1 8-8h120a8 8 0 0 1 8 8v20" />
      <Bun x={120} y={36} h={24} />
      <g strokeDasharray="3 4">
        <Pill x={52} y={122} w={52} h={26} />
        <Pill x={120} y={122} w={52} h={26} />
        <Pill x={188} y={122} w={52} h={26} />
      </g>
    </Art>
  );
}

export function SessionsArt() {
  return (
    <Art>
      <path
        d="M72 44v-6a8 8 0 0 1 8-8h116a8 8 0 0 1 8 8v60a8 8 0 0 1-8 8h-6"
        stroke={faint}
      />
      <path d="M58 58v-6a8 8 0 0 1 8-8h116a8 8 0 0 1 8 8v60a8 8 0 0 1-8 8h-6" />
      <rect x="44" y="58" width="132" height="76" rx="8" fill={paper} />
      <path d={chevron(58, 72)} stroke={ink} />
      <Cursor x={70} y={71.5} />
      <path d="M58 104h56M58 112h82M58 120h66" stroke={faint} />
      <Bun x={170} y={112} h={22} />
    </Art>
  );
}

export function ErrorArt() {
  return (
    <Art>
      <path
        d="M22 73h12M18 80h16M24 87h10"
        stroke={faint}
        strokeDasharray="1 4"
      />
      <Bun x={66} y={80} h={26} />
      <path d="M98 80h18M144 80h16" />
      <path d="M124 74l12 12M136 74l-12 12" stroke={ink} />
      <rect x="160" y="50" width="62" height="60" rx="8" fill={paper} />
      <path d="M160 66h62" />
      <path d="M172 82h38M172 94h24" stroke={faint} />
    </Art>
  );
}

export function UsageArt() {
  return (
    <Art>
      <path d="M22 100h14M16 107h20M26 114h10" stroke={faint} />
      <path d="M40 120h172" />
      <Bun x={70} y={107} h={22} />
      <g strokeDasharray="3 4" transform={slant(118)}>
        <rect x="112" y="84" width="18" height="34" rx="9" />
        <rect x="142" y="64" width="18" height="54" rx="9" />
        <rect x="172" y="42" width="18" height="76" rx="9" />
      </g>
    </Art>
  );
}
