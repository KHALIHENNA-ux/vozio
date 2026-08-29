import Link from "next/link";
import Wordmark from "../../components/Wordmark";
import ui from "../../ui.module.css";
import { signUp } from "../actions";
import styles from "../auth.module.css";

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; sent?: string }>;
}) {
  const { error, sent } = await searchParams;

  return (
    <main className={styles.wrap}>
      <div className={styles.aura} aria-hidden="true" />

      <div className={styles.head}>
        <Link href="/" aria-label="Vozio home">
          <Wordmark size={28} />
        </Link>
        <div>
          <h1 className={styles.title}>Create your account</h1>
          <p className={styles.sub}>Your dashboard is set up on first sign-in.</p>
        </div>
      </div>

      <div className={styles.card}>
        {error ? (
          <p className={`${ui.alert} ${ui.alertError}`} role="alert">
            {error}
          </p>
        ) : null}
        {sent ? (
          <p className={`${ui.alert} ${ui.alertNotice}`}>
            Check your inbox and click the confirmation link. Your dashboard is set up on first
            sign-in.
          </p>
        ) : null}

        <form action={signUp} className={styles.form}>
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
              autoComplete="new-password"
              minLength={8}
              required
            />
            <span className={ui.hint}>At least 8 characters.</span>
          </label>
          <button className={`${ui.btn} ${ui.btnPrimary} ${ui.btnBlock}`} type="submit">
            Create account
          </button>
        </form>
      </div>

      <p className={styles.alt}>
        Already have an account?{" "}
        <Link className={ui.link} href="/login">
          Sign in
        </Link>
      </p>
    </main>
  );
}
