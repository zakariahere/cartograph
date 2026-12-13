import { useEffect, useMemo, useState } from "react";

/**
 * The two side panels fold away so the map gets the screen. Each side remembers what the person chose, once for
 * narrow screens and once for wide ones: a laptop and a big monitor want different things from the same person.
 * Until they choose, a side is folded on a narrow screen and open on a wide one.
 */
export type Side = "rail" | "panel";

/** Below these widths a side starts folded. The tree goes first: the inspector says more about a selection. */
export const NARROW: Record<Side, string> = {
  rail: "(max-width: 1599px)",
  panel: "(max-width: 1439px)",
};

const key = (side: Side, narrow: boolean) => `cartograph.${side}.${narrow ? "narrow" : "wide"}`;

const read = (k: string): boolean | undefined => {
  const v = localStorage.getItem(k);
  return v === "open" ? true : v === "closed" ? false : undefined;
};

export const useSide = (side: Side): readonly [open: boolean, toggle: () => void] => {
  const mq = useMemo(() => matchMedia(NARROW[side]), [side]);
  const [narrow, setNarrow] = useState(mq.matches);
  // bumped on each choice so the hook reads the stored value again
  const [, setChosen] = useState(0);
  useEffect(() => {
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [mq]);
  const open = read(key(side, narrow)) ?? !narrow;
  const toggle = () => {
    localStorage.setItem(key(side, narrow), open ? "closed" : "open");
    setChosen((n) => n + 1);
  };
  return [open, toggle] as const;
};

/** A window with a side bar, the bar filled when it shows: the glyph editors use for the same switch. */
export const SideIcon = ({ side, open }: { side: Side; open: boolean }) => {
  const x = side === "rail" ? 3 : 13;
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
      <path d={side === "rail" ? "M7.5 3.5v13" : "M12.5 3.5v13"} />
      {open && <rect x={x} y="4" width="4" height="12" rx="1" fill="currentColor" stroke="none" opacity="0.55" />}
    </svg>
  );
};
