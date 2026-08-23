import Link from "next/link";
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
      <h1 className={styles.title}>Vozio</h1>
      <p className={styles.sub}>Create your merchant account.</p>

      {error ? <p className={styles.error}>{error}</p> : null}
      {sent ? (
        <p className={styles.notice}>
          Check your inbox and click the confirmation link. Your dashboard is set up on first
          sign-in.
        </p>
      ) : null}

      <form action={signUp} className={styles.form}>
        <label className={styles.label}>
          Email
          <input className={styles.input} type="email" name="email" autoComplete="email" required />
        </label>
        <label className={styles.label}>
          Password
          <input
            className={styles.input}
            type="password"
            name="password"
            autoComplete="new-password"
            minLength={8}
            required
          />
        </label>
        <button className={styles.button} type="submit">
          Create account
        </button>
      </form>

      <p className={styles.alt}>
        Already have an account? <Link href="/login">Sign in</Link>
      </p>
    </main>
  );
}
