import ui from "../ui.module.css";

/**
 * The mark is a three-bar level meter: the shape a voice makes on a line.
 *
 * The violet gradient lives on the wrapper in CSS rather than in an SVG
 * <defs>, so the mark can appear twice on a page without colliding ids, and so
 * the brand gradient stays a single token.
 */
export default function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span className={ui.brand}>
      <span
        className={ui.brandMark}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg viewBox="0 0 32 32" width={size} height={size} focusable="false">
          <g fill="#fff" fillOpacity="0.95">
            <rect x="9" y="13" width="3" height="6" rx="1.5" />
            <rect x="14.5" y="8" width="3" height="16" rx="1.5" />
            <rect x="20" y="11.5" width="3" height="9" rx="1.5" />
          </g>
        </svg>
      </span>
      Vozio
    </span>
  );
}
