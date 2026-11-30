import styles from "./auth.module.css";

export function SignOutButton() {
  return (
    <form action="/auth/logout" method="post">
      <button className={styles.secondaryButton} type="submit">
        Sign out
      </button>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
