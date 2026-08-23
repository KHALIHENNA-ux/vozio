import Link from "next/link";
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
      <h1 className={styles.title}>Vozio</h1>
      <p className={styles.sub}>Sign in to your dashboard.</p>

      {error ? <p className={styles.error}>{error}</p> : null}

      <form action={signIn} className={styles.form}>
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
            autoComplete="current-password"
            required
          />
        </label>
        <button className={styles.button} type="submit">
          Sign in
        </button>
      </form>

      <p className={styles.alt}>
        No account? <Link href="/signup">Create one</Link>
      </p>
    </main>
  );
}
