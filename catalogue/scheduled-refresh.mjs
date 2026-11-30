const MINUTE = 60_000;
export const REFRESH_WEEK_MS = 7 * 24 * 60 * MINUTE;
const COOLDOWN = 30 * MINUTE;
const MAX_COOLDOWN = 6 * 60 * MINUTE;

export async function runScheduledRefresh(db, refreshBook) {
  const now = Date.now();
  const lease = crypto.randomUUID();
  const control = await db.prepare(
    `UPDATE catalogue_refresh_control SET lease_token = ?, lease_until = ?
     WHERE id = 1 AND lease_until <= ? AND next_run_at <= ?
     RETURNING failure_streak`
  ).bind(lease, now + 5 * MINUTE, now, now).first();
  if (!control) return;

  const release = (nextRun, failures) => db.prepare(
    `UPDATE catalogue_refresh_control
     SET lease_token = NULL, lease_until = 0, next_run_at = ?, failure_streak = ?
     WHERE id = 1 AND lease_token = ?`
  ).bind(nextRun, failures, lease);

  try {
    const book = await db.prepare(
      `WITH schedule AS (
         SELECT b.id, b.title, b.author, b.lang, b.sort_order, s.outcomes_json,
           CASE WHEN s.last_attempt_at IS NOT NULL
                 AND COALESCE(unixepoch(b.checked_at) * 1000, 0) <= s.last_attempt_at
                THEN s.next_check_at
                ELSE CASE WHEN b.checked_at IS NULL
                          THEN COALESCE(unixepoch(b.created_at) * 1000, 0) + ?
                          WHEN b.lookup_state = 'pending' THEN COALESCE(unixepoch(b.checked_at) * 1000, 0) + ?
                          ELSE COALESCE(unixepoch(b.checked_at) * 1000, 0) + ?
                     END
           END AS due_at
         FROM books b LEFT JOIN catalogue_refresh_books s ON s.book_id = b.id
         WHERE b.series_only = 0
       )
       SELECT id, title, author, lang, outcomes_json FROM schedule
       WHERE due_at <= ? ORDER BY due_at, sort_order DESC, id LIMIT 1`
    ).bind(5 * MINUTE, COOLDOWN, REFRESH_WEEK_MS, now).first();

    if (!book) {
      await release(0, control.failure_streak).run();
      return;
    }

    let outcomes;
    try {
      outcomes = await refreshBook(book, now);
    } catch (error) {
      console.error("Scheduled audiobook refresh failed", book.id, error.message);
      outcomes = { worker: { status: "unknown" } };
    }
    const failed = Object.values(outcomes).some(outcome => outcome.status === "unknown");
    const failures = failed ? Math.min(control.failure_streak + 1, 8) : 0;
    const delay = failed ? Math.min(COOLDOWN * 2 ** (failures - 1), MAX_COOLDOWN) : 8 * MINUTE;
    const nextCheck = failed ? now + delay : now + REFRESH_WEEK_MS;
    await db.batch([
      db.prepare(
        `INSERT INTO catalogue_refresh_books (book_id, last_attempt_at, next_check_at, outcomes_json)
         SELECT id, ?, ?, ? FROM books WHERE id = ?
         ON CONFLICT (book_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
           next_check_at = excluded.next_check_at, outcomes_json = excluded.outcomes_json`
      ).bind(now, nextCheck, JSON.stringify(outcomes), book.id),
      release(now + delay, failures),
    ]);
    console.log("Scheduled audiobook refresh", { bookId: book.id, outcomes, cooldownMinutes: failed ? delay / MINUTE : 0 });
  } catch (error) {
    await release(now + COOLDOWN, control.failure_streak).run();
    throw error;
  }
}
