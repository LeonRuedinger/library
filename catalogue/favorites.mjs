// An empty scope is the overall competition. Opening a genre initializes only that genre.
export async function favorites(db, body, today, json) {
  const { year, scope, month, bookId } = body ?? {};
  const cutoff = today.slice(0, 7);
  if (!Number.isInteger(year) || year < 1000 || year > Number(today.slice(0,4)) ||
      typeof scope !== "string" || scope.length > 100 ||
      ((month !== undefined || bookId !== undefined) &&
       (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
        !month.startsWith(year + "-") || month >= cutoff || typeof bookId !== "string" || !bookId))) {
    return json({error:"Invalid favorite."}, 400);
  }

  // Reconcile edits to dates, shelves and genres in the same transaction as the pick.
  const eligible = `WITH eligible AS (
    SELECT id, substr(finished,1,7) AS period FROM books
    WHERE archived=1 AND series_only=0 AND (?1='' OR genre=?1)
      AND substr(finished,1,4)=?2 AND substr(finished,1,7) < ?3
      AND length(finished) IN (7,10)
      AND date(substr(finished,1,7)||'-01','+0 days')=substr(finished,1,7)||'-01'
      AND (length(finished)=7 OR date(finished,'+0 days')=finished)
  ) `;
  const query = (sql, ...args) => db.prepare(eligible + sql).bind(scope, String(year), cutoff, ...args);
  const statements = [
    query(`DELETE FROM monthly_favorites WHERE scope=?1 AND substr(month,1,4)=?2
      AND (NOT EXISTS (SELECT 1 FROM eligible WHERE period=month AND id=book_id)
        OR (automatic=1 AND (SELECT count(*) FROM eligible WHERE period=month)>1))`),
    query(`INSERT OR IGNORE INTO monthly_favorites(scope,month,book_id,automatic)
      SELECT ?1,period,min(id),1 FROM eligible GROUP BY period HAVING count(*)=1`)
  ];
  if (month) statements.push(query(`INSERT INTO monthly_favorites(scope,month,book_id,automatic)
    SELECT ?1,period,id,0 FROM eligible WHERE period=?4 AND id=?5
      AND (SELECT count(*) FROM eligible WHERE period=?4)>1
    ON CONFLICT(scope,month) DO UPDATE SET book_id=excluded.book_id,automatic=0 RETURNING book_id`, month, bookId));

  // Until duels are introduced, only the earliest nonempty month can seed the year.
  statements.push(
    query(`DELETE FROM yearly_favorites WHERE scope=?1 AND year=?2 AND NOT EXISTS
      (SELECT 1 FROM monthly_favorites m WHERE m.scope=?1 AND m.month=(SELECT min(period) FROM eligible)
       AND m.month=yearly_favorites.month AND m.book_id=yearly_favorites.book_id)`),
    query(`INSERT OR IGNORE INTO yearly_favorites(scope,year,month,book_id)
      SELECT scope,?2,month,book_id FROM monthly_favorites WHERE scope=?1 AND month=(SELECT min(period) FROM eligible)`),
    query(`SELECT e.period,e.id,m.book_id AS winner,y.book_id AS favorite,y.month AS since
      FROM eligible e LEFT JOIN monthly_favorites m ON m.scope=?1 AND m.month=e.period
      LEFT JOIN yearly_favorites y ON y.scope=?1 AND y.year=?2 ORDER BY e.period,e.id`)
  );
  const results = await db.batch(statements);
  if (month && !results[2].results.length) return json({error:"Ineligible book."}, 409);
  return json({entries:results.at(-1).results});
}
