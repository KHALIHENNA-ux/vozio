import Link from "next/link";
import type { ReactNode } from "react";
import Wordmark from "./Wordmark";
import ui from "../ui.module.css";

/**
 * The signed-in chrome, shared by every dashboard screen so the product feels
 * like one place. Navigation only - each screen passes its own actions as
 * children, because they are not the same everywhere.
 */
export default function AppBar({
  current,
  children,
}: {
  current: "dashboard" | "orders" | "billing";
  children?: ReactNode;
}) {
  const link = (page: "dashboard" | "orders" | "billing") =>
    current === page ? `${ui.navLink} ${ui.navLinkOn}` : ui.navLink;

  return (
    <header className={ui.topbar}>
      <Link href="/dashboard" aria-label="Vozio dashboard">
        <Wordmark size={26} />
      </Link>

      <nav className={ui.nav} aria-label="Main">
        <Link
          className={link("dashboard")}
          href="/dashboard"
          aria-current={current === "dashboard" ? "page" : undefined}
        >
          Dashboard
        </Link>
        <Link
          className={link("orders")}
          href="/orders"
          aria-current={current === "orders" ? "page" : undefined}
        >
          Orders
        </Link>
        <Link
          className={link("billing")}
          href="/billing"
          aria-current={current === "billing" ? "page" : undefined}
        >
          Billing
        </Link>
      </nav>

      <div className={ui.topbarActions}>{children}</div>
    </header>
  );
}
