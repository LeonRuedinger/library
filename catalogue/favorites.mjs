const eligible = `WITH eligible AS (
    SELECT id, substr(finished,1,7) AS period FROM books
    WHERE archived=1 AND series_only=0 AND (?1='' OR genre=?1)
      AND substr(finished,1,4)>='1000' AND (?2='' OR substr(finished,1,4)=?2) AND substr(finished,1,7) < ?3
      AND length(finished) IN (7,10)
      AND date(substr(finished,1,7)||'-01','+0 days')=substr(finished,1,7)||'-01'
      AND (length(finished)=7 OR date(finished,'+0 days')=finished)
  ) `;

// Read all seasons in one snapshot. Recheck contenders against the archive
// without writing picks or initializing unvisited genre competitions.
async function history(db, scope, cutoff) {
  const {results} = await db.prepare(eligible + `  SELECT period, CASE WHEN count(*)=1 THEN min(id)
    ELSE max(CASE WHEN m.automatic=0 AND m.book_id=id THEN id END) END AS pick,
    d.incumbent,d.challenger,d.winner
  FROM eligible LEFT JOIN monthly_favorites m ON m.scope=?1 AND m.month=period
    LEFT JOIN reading_duels d ON d.scope=?1 AND d.month=period
  GROUP BY period ORDER BY period`).bind(scope,"",cutoff).all();
  const seasons = [];
  for (const {period,pick,incumbent,challenger,winner} of results) {
    const year = Number(period.slice(0,4));
    let season = seasons.at(-1);
    if (season?.year !== year) {
      season = {year, rounds:[], favorite:null, since:null, defenses:0, complete:true};
      seasons.push(season);
    }
    const previous = season.favorite;
    const valid = pick && incumbent === previous && challenger === pick;
    let champion = null;
    if (season.complete && pick) {
      if (!previous) champion = pick;
      else if (valid) champion = winner;
    }
    season.rounds.push({period,pick,opponent:season.complete ? previous : null,champion});
    if (!champion) season.complete = false;
    else if (champion === previous) season.defenses++;
    else {
      season.favorite = champion;
      season.since = period;
      season.defenses = 0;
    }
  }
  for (const season of seasons) season.awarded = season.complete && season.year < Number(cutoff.slice(0,4));
  return {seasons:seasons.reverse()};
}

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

  if (body.history === true) {
    if (month || body.duel !== undefined) return json({error:"Read-only history."},400);
    return json(await history(db,scope,cutoff));
  }

  // Reconcile edits to dates, shelves and genres in the same transaction as the pick.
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

  // Follow only contiguous decisions with the same two contenders. A missing
  // monthly choice or a changed matchup ends the valid prefix of the season.
  const chain = `, rounds AS (
    SELECT period, row_number() OVER (ORDER BY period) AS n, m.book_id AS pick
    FROM (SELECT DISTINCT period FROM eligible)
    LEFT JOIN monthly_favorites m ON m.scope=?1 AND m.month=period
  ), played(n,period,champion,since) AS (
    SELECT n,period,pick,period FROM rounds WHERE n=1 AND pick IS NOT NULL
    UNION ALL
    SELECT r.n,r.period,d.winner,
      CASE WHEN d.winner=p.champion THEN p.since ELSE r.period END
    FROM played p JOIN rounds r ON r.n=p.n+1
    JOIN reading_duels d ON d.scope=?1 AND d.month=r.period
      AND d.incumbent=p.champion AND d.challenger=r.pick
  ), current AS (SELECT * FROM played ORDER BY n DESC LIMIT 1) `;
  statements.push(query(chain + `DELETE FROM reading_duels WHERE scope=?1 AND substr(month,1,4)=?2
    AND month NOT IN (SELECT period FROM played WHERE n>1)`));

  const {duel} = body;
  if (duel !== undefined) {
    if (month || !duel || ![duel.period,duel.incumbent,duel.challenger,duel.winner].every(v => typeof v === "string" && v)
        || ![duel.incumbent,duel.challenger].includes(duel.winner)
        || (duel.undo !== undefined && typeof duel.undo !== "boolean")) {
      return json({error:"Invalid duel."},400);
    }
    const action = duel.undo
      ? `DELETE FROM reading_duels WHERE scope=?1 AND month=?4 AND incumbent=?5 AND challenger=?6
          AND winner=?7 AND month=(SELECT period FROM current) RETURNING month`
      : `INSERT INTO reading_duels(scope,month,incumbent,challenger,winner)
          SELECT ?1,r.period,c.champion,r.pick,?7 FROM current c JOIN rounds r ON r.n=c.n+1
          WHERE r.period=?4 AND c.champion=?5 AND r.pick=?6 RETURNING month`;
    statements.push(query(chain + action, duel.period,duel.incumbent,duel.challenger,duel.winner));
  }
  statements.push(
    query(chain + `DELETE FROM yearly_favorites WHERE scope=?1 AND year=?2
      AND NOT EXISTS (SELECT 1 FROM current WHERE champion=book_id AND since=month)`),
    query(chain + `INSERT OR IGNORE INTO yearly_favorites(scope,year,month,book_id)
      SELECT ?1,?2,since,champion FROM current`),
    query(chain + `SELECT e.period,e.id,r.pick AS winner,c.champion AS favorite,c.since, prev.since AS previousSince,
      r.n=c.n+1 AND r.pick IS NOT NULL AS pending, d.winner AS decided
      FROM eligible e JOIN rounds r ON r.period=e.period LEFT JOIN current c ON 1 LEFT JOIN played prev ON prev.n=r.n-1
      LEFT JOIN reading_duels d ON d.scope=?1 AND d.month=e.period ORDER BY e.period,e.id`),
    query(chain + `SELECT month AS period,incumbent,challenger,winner FROM reading_duels
      WHERE scope=?1 AND month=(SELECT period FROM current)`)
  );
  const results = await db.batch(statements);
  if (month && !results[2].results.length) return json({error:"Ineligible book."}, 409);
  if (duel && !results[3].results.length) return json({error:"Stale duel."},409);
  return json({entries:results.at(-2).results,last:results.at(-1).results[0] ?? null});
}
