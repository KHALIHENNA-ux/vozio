import ui from "../ui.module.css";

/**
 * One status, everywhere. Presentation only - it renders whatever status
 * string it is handed and never decides anything.
 *
 * Three signals carry the meaning, so none of them is load-bearing on its own:
 * a written label, a dot shape (filled = settled, hollow = waiting, pulsing =
 * in flight), and a colour. Read it in greyscale and it still parses.
 *
 * An unknown status renders as itself in neutral rather than disappearing - if
 * the backend grows a status the dashboard has not heard of, a merchant should
 * see the new word, not a blank cell.
 */

type Look = { label: string; tone: string; shape?: "hollow" | "live" };

const LOOKS: Record<string, Look> = {
  // Order statuses.
  confirmed: { label: "Confirmed", tone: ui.toneConfirmed },
  cancelled: { label: "Cancelled", tone: ui.toneCancelled },
  no_answer: { label: "No answer", tone: ui.toneNoAnswer, shape: "hollow" },
  callback_requested: { label: "Callback", tone: ui.toneCallback, shape: "hollow" },
  pending: { label: "Pending", tone: ui.tonePending, shape: "hollow" },
  calling: { label: "Calling", tone: ui.toneCalling, shape: "live" },
  failed: { label: "Failed", tone: ui.toneFailed },

  // Whether a flow is switched on for this merchant.
  enabled: { label: "Enabled", tone: ui.toneConfirmed },
  disabled: { label: "Off", tone: ui.tonePending, shape: "hollow" },

  // Flow availability, used on the landing page.
  live: { label: "Live", tone: ui.toneLive },
  testing: { label: "In testing", tone: ui.toneTesting, shape: "hollow" },
  planned: { label: "Planned", tone: ui.tonePlanned, shape: "hollow" },
};

export default function StatusBadge({
  status,
  className = "",
}: {
  status: string;
  className?: string;
}) {
  const look = LOOKS[status] ?? { label: status.replace(/_/g, " "), tone: "", shape: "hollow" as const };

  const dot = [ui.dot, look.shape === "hollow" ? ui.dotHollow : "", look.shape === "live" ? ui.dotLive : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={[ui.badge, look.tone, className].filter(Boolean).join(" ")}>
      <span className={dot} aria-hidden="true" />
      {look.label}
    </span>
  );
}
