/** One 16px outline icon set, so the shell does not mix emoji and font glyphs. */
const paths = {
  chevron: <path d="m6 4 4 4-4 4" />,
  database: <><ellipse cx="8" cy="4" rx="5" ry="2" /><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" /><path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" /></>,
  collection: <><path d="M6 3c-1.5 0-2 .6-2 1.8v1.4C4 7.3 3.5 8 2.5 8 3.5 8 4 8.7 4 9.800v1.400C4 12.4 4.5 13 6 13" /><path d="M10 3c1.5 0 2 .6 2 1.800v1.400c0 1.1.5 1.8 1.5 1.8-1 0-1.5.7-1.5 1.800v1.400c0 1.2-.5 1.8-2 1.8" /></>,
  view: <><path d="M1.5 8S4 3.75 8 3.75 14.5 8 14.5 8 12 12.25 8 12.25 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="1.75" /></>,
  folder: <path d="M1.75 4.250h4.500l1.35 1.500h6.650v7H1.750z" />,
  home: <><path d="M2 7.25 8 2.500l6 4.75" /><path d="M3.5 6.500v7h3v-4h3v4h3v-7" /></>,
  plus: <path d="M8 3v10M3 8h10" />,
  settings: <><path d="M2 4.500h6M12 4.500h2M2 11.500h2M8 11.500h6" /><circle cx="10" cy="4.5" r="1.75" /><circle cx="6" cy="11.5" r="1.75" /></>,
  query: <><path d="m3 4 4 4-4 4" /><path d="M8.5 12H13" /></>,
  sql: <><path d="M2.5 3h11v10h-11z" /><path d="M2.5 6.500h11M6.5 6.500V13" /></>,
  search: <><circle cx="7" cy="7" r="4.25" /><path d="m10.25 10.25 3.25 3.25" /></>,
  transfer: <><path d="M2.5 5.500h10M10 3l2.5 2.500L10 8" /><path d="M13.5 10.500h-10M6 8l-2.5 2.500L6 13" /></>,
  connection: <><path d="M5.5 2v3M10.5 2v3M3.5 5h9v2.500a4.5 4.5 0 0 1-9 0Z" /><path d="M8 12v2.5" /></>,
  history: <><circle cx="8" cy="8" r="5.75" /><path d="M8 4.750V8l2.25 1.5" /></>,
  notes: <><path d="M3.5 2.500h9v11h-9z" /><path d="M6 5.500h4M6 8h4M6 10.500h2.5" /></>,
  admin: <><path d="M2.5 13.500h11" /><path d="M4.5 11V7.500M8 11V3.500M11.5 11V6" /></>,
  stream: <path d="M1.5 8.500h3l2-5 3 9 2-4h3" />,
  update: <><path d="M8 10.500v-8M5 5.500l3-3 3 3" /><path d="M3 13.500h10" /></>,
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 14, style }: { name: IconName; size?: number; style?: React.CSSProperties }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0, ...style }}
    >
      {paths[name]}
    </svg>
  );
}

/** Disclosure arrow of trees and menus: points right when closed, down when open. */
export function Chevron({ open, size = 12 }: { open: boolean; size?: number }) {
  return <Icon name="chevron" size={size} style={{ transform: open ? 'rotate(90deg)' : undefined }} />;
}
