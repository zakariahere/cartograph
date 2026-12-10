/**
 * The two identity marks of @zakaria/brand-kit, ported as they are (same paths, same classes),
 * so brand.css styles them. Source: cvnext/brand-kit/src/identity.
 */

/** The flat ZB monogram on its 2:1 canvas. Never under 32px wide. */
export const ZBMonogram = ({ size = 52, title }: { size?: number; title?: string }) => (
  <svg
    className="bk-monogram"
    viewBox="0 0 200 100"
    width={size}
    height={size / 2}
    fill="none"
    role={title ? "img" : undefined}
    aria-hidden={title ? undefined : true}
    aria-label={title}
  >
    <path
      d="M0 0h112L98 18H13Z M123 0h45c30 0 38 32 17 45 26 14 16 55-17 55H44l16-20h104c17 0 17-23 0-23H80l16-20h66c14 0 14-19 0-19h-53Z"
      fill="currentColor"
    />
    <path d="M68 24h25L34 100H9Z" fill="#0875ff" style={{ fill: "var(--bk-logo-blue, #0875ff)" }} />
  </svg>
);

/** Five parallel paths bending through a Z, with one ice pulse. A backdrop for a dark island. */
export const SignalPaths = ({ pulse = "once" }: { pulse?: "once" | "loop" | "off" }) => (
  <svg className={`bk-signal${pulse !== "once" ? ` bk-signal--${pulse}` : ""}`} viewBox="0 0 700 640" fill="none" aria-hidden="true">
    {[0, 26, 52, 78, 104].map((o) => (
      <path key={o} d={`M-70 ${100 + o} H${590 - o} L${100 + o} ${505 - o} H760`} pathLength="1" />
    ))}
    {pulse !== "off" && <path className="bk-signal__pulse" d="M-70 152H538L152 453H760" pathLength="1" />}
  </svg>
);
