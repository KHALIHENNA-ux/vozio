import Link from "next/link";
import Wordmark from "../../components/Wordmark";
import ui from "../../ui.module.css";
import { signIn } from "../actions";
import styles from "../auth.module.css";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    <main className={styles.wrap}>
      <div className={styles.aura} aria-hidden="true" />

      <div className={styles.head}>
        <Link href="/" aria-label="Vozio home">
          <Wordmark size={28} />
        </Link>
        <div>
          <h1 className={styles.title}>Sign in</h1>
          <p className={styles.sub}>Your orders and calls are waiting.</p>
        </div>
      </div>

      <div className={styles.card}>
        {error ? (
          <p className={`${ui.alert} ${ui.alertError}`} role="alert">
            {error}
          </p>
        ) : null}

        <form action={signIn} className={styles.form}>
          <label className={ui.field}>
            <span className={ui.label}>Email</span>
            <input className={ui.input} type="email" name="email" autoComplete="email" required />
          </label>
          <label className={ui.field}>
            <span className={ui.label}>Password</span>
            <input
              className={ui.input}
              type="password"
              name="password"
              autoComplete="current-password"
              required
            />
          </label>
          <button className={`${ui.btn} ${ui.btnPrimary} ${ui.btnBlock}`} type="submit">
            Sign in
          </button>
        </form>
      </div>

      <p className={styles.alt}>
        No account?{" "}
        <Link className={ui.link} href="/signup">
          Create one
        </Link>
      </p>
    </main>
  );
}
