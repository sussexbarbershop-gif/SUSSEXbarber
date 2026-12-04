/**
 * How often one address may use the endpoints that need no password — and, at
 * the foot of this file, how many wrong passwords and PINs it may try.
 *
 * The diary is the thing worth protecting, and the way to damage it is not to
 * break in — it is to book it. `MOST_PER_CUSTOMER` caps what one phone number
 * may hold, but a script that types a different number each time walks past
 * that and fills next week. It needs no skill and no tools: the form is public
 * and it is meant to be.
 *
 * Counted in Postgres and not in memory. The panel's own login throttle keeps
 * its count in a Map, and says so in its comment: on a fleet of serverless
 * functions each cold start begins at zero, so it slows a casual guess and
 * nothing more. A count that has to survive that has to live somewhere both
 * requests can see, and the database is the only such place this shop has.
 *
 * Fixed windows, not a sliding one. A burst can straddle a boundary and get
 * roughly double the allowance for a moment; a sliding window costs a second
 * query and a barber shop does not care about the difference.
 */

const { db, withNewSchema } = require('./db');

/**
 * The rules, by action. One place, so tightening them is one edit.
 *
 *   perHour   what a real customer could plausibly do in an hour
 *   perDay    what stops the hour limit being used sixteen times over
 *
 * The numbers do not have to be tight to work, and there is a reason not to
 * make them tighter than they need to be: **an address is not a person.**
 * Mobile carriers put hundreds of customers behind one of them, so two people
 * on 4G in Wassenaar can arrive here looking like one. Set these low enough
 * and a busy Saturday turns real customers away — which is the damage this was
 * written to prevent, arriving by the front door.
 *
 * So the gap is what does the work, not the ceiling. A customer books one
 * haircut; a script books hundreds. Anywhere in between is a safe place to
 * draw the line, and lower is only better up to the point where a family of
 * four on one wifi stops fitting.
 */
const RULES = {
  // One customer books one haircut. Four is a family from one address; eight
  // in an hour is not a household, and a script does not stop at eight.
  addBooking:    { perHour: 8,  perDay: 20 },
  // Count refused legacy public requests too. Authenticated staff bypass this.
  cancelBooking: { perHour: 10, perDay: 40 },
  // Phone/email lookup sends mail only; it never returns customer records.
  myBookings:    { perHour: 20, perDay: 60 },
  // On top of the delay that already grows with each wrong answer. The owner
  // mistyping their password must never be locked out of their own panel, and
  // a correct password clears the count — so this only ever counts failures.
  adminLogin:    { perHour: 15, perDay: 60 },
  // Reading what a cancel link points at. The page asks once when it opens, so
  // a customer needs one; a token being brute-forced needs millions.
  lookupCancel:  { perHour: 30, perDay: 100 },
  cancelByLink:  { perHour: 10, perDay: 30 },
  // Wrong owner PINs, from someone who already holds the panel password —
  // every barber does. A PIN is four to six digits, so the per-address limit
  // alone still lets a spread-out guesser through; `allPerDay` caps wrong PINs
  // from every address together. Reaching it locks the PIN pages for the rest
  // of the day, which only happens under an actual attack, and an unlock pass
  // already issued keeps working.
  ownerPin:      { perHour: 10, perDay: 30, allPerDay: 100 }
};

/**
 * The caller's address, as Vercel reports it.
 *
 * Vercel sets both of these at the edge and overwrites whatever arrived, so
 * they cannot be forged from outside. Off Vercel — a local run — there is no
 * header and everybody shares one bucket, which is wrong but harmless: there
 * is nobody else on localhost.
 */
function callerKey(req) {
  const headers = (req && req.headers) || {};
  const forwarded = String(headers['x-forwarded-for'] || '').split(',')[0].trim();
  return String(headers['x-real-ip'] || '').trim() || forwarded || 'unknown';
}

/** One counter, one window. Returns how many hits are now in it. */
async function bump(sql, bucket, seconds) {
  const rows = await withNewSchema(() => sql`
    INSERT INTO rate_limit (bucket, window_at, hits)
    VALUES (${bucket},
            to_timestamp(floor(extract(epoch from now()) / ${seconds}) * ${seconds}),
            1)
    ON CONFLICT (bucket, window_at)
      DO UPDATE SET hits = rate_limit.hits + 1
    RETURNING hits`);
  return Number((rows[0] || {}).hits || 0);
}

/**
 * Has this address had enough for now?
 *
 * Returns '' when the request may go ahead, or a sentence to answer with.
 *
 * **Fails open.** If the count cannot be read — the database is having a bad
 * moment, the table is mid-migration — the request is allowed and the reason
 * is logged. The other way round, one unrelated fault would turn every
 * customer away, and a shop losing real bookings to a bug it cannot see is a
 * worse day than a shop that was briefly easy to spam.
 */
async function tooMany(req, action) {
  const rule = RULES[action];
  if (!rule) return '';

  try {
    const sql = db();
    const who = callerKey(req);
    const [hour, day] = await Promise.all([
      bump(sql, `${action}:h:${who}`, 3600),
      bump(sql, `${action}:d:${who}`, 86400)
    ]);
    if (hour <= rule.perHour && day <= rule.perDay) return '';

    console.warn(`[limit] ${action} from ${who}: ${hour}/h ${day}/d`);
    // Deliberately vague about which limit, and deliberately clear about what
    // to do instead. The one person this ever reaches by accident is a real
    // customer at a busy address, and the shop's phone still works.
    return action === 'adminLogin'
      ? 'Too many attempts. Wait a while and try again.'
      : 'Too many requests from here. Please call the shop and we will book you in.';
  } catch (err) {
    console.error('[limit] could not count, allowing through:', err.message);
    return '';
  }
}

/** Forget an address's failures. Called when a login succeeds. */
async function forget(req, action) {
  try {
    const sql = db();
    const who = callerKey(req);
    await sql`DELETE FROM rate_limit WHERE bucket IN (${`${action}:h:${who}`},
                                                      ${`${action}:d:${who}`})`;
  } catch (err) {
    // Nothing depends on this. The window expires on its own.
  }
}

// ---------------------------------------------------------------------------
// Wrong secrets on every panel action, not only on the sign-in form
// ---------------------------------------------------------------------------
//
// The bug this fixes: only `adminLogin` was counted. Every other action that
// takes the panel password (allBookings, runReminders, addBookingByShop, the
// owner's pages) checked it and, when wrong, waited out throttleFailedLogin()
// — a per-process delay that parallel requests do not queue behind. So a
// script could guess the password through `allBookings` at whatever rate it
// could open connections, and anyone with the password could guess the owner's
// four-digit PIN the same way. Now every wrong password lands in the same
// `adminLogin` buckets as the sign-in form, and wrong PINs in `ownerPin`.
//
// Failures only: a correct secret is never counted, so a busy panel is never
// slowed. But once an address is over the limit, even a correct guess from it
// is refused until the window passes — otherwise the limit would only hide
// which wrong guesses were wrong, and the right one would still get in.

/** The windows `bump()` writes, read without adding to them. */
async function hitsNow(sql, action, who) {
  const rows = await withNewSchema(() => sql`
    SELECT bucket, hits FROM rate_limit
     WHERE (bucket = ${`${action}:h:${who}`}
            AND window_at = to_timestamp(floor(extract(epoch from now()) / 3600) * 3600))
        OR (bucket = ${`${action}:d:${who}`}
            AND window_at = to_timestamp(floor(extract(epoch from now()) / 86400) * 86400))`);
  const hits = suffix => Number((rows.find(r => r.bucket === `${action}:${suffix}:${who}`) || {}).hits || 0);
  return { hour: hits('h'), day: hits('d') };
}

/**
 * True when this address has already used up its wrong guesses for `action`.
 * Fails open, like tooMany(): a counter that cannot be read must not lock the
 * shop out of its own panel.
 */
async function isBlocked(req, action) {
  const rule = RULES[action];
  if (!rule) return false;
  try {
    const sql = db();
    const mine = await hitsNow(sql, action, callerKey(req));
    if (mine.hour >= rule.perHour || mine.day >= rule.perDay) return true;
    if (rule.allPerDay) {
      const all = await hitsNow(sql, action, 'all');
      if (all.day >= rule.allPerDay) return true;
    }
    return false;
  } catch (err) {
    console.error('[limit] could not read', action, 'failures, allowing through:', err.message);
    return false;
  }
}

/** Count one wrong secret against this address (and against everybody). */
async function recordFailure(req, action) {
  const rule = RULES[action];
  if (!rule) return;
  try {
    const sql = db();
    const who = callerKey(req);
    const bumps = [bump(sql, `${action}:h:${who}`, 3600), bump(sql, `${action}:d:${who}`, 86400)];
    if (rule.allPerDay) bumps.push(bump(sql, `${action}:d:all`, 86400));
    await Promise.all(bumps);
    console.warn(`[limit] wrong ${action === 'ownerPin' ? 'PIN' : 'password'} from ${who}`);
  } catch (err) {
    console.error('[limit] could not count a wrong', action, err.message);
  }
}

/**
 * Throw away windows that have passed.
 *
 * Run once a day from the cron rather than on the hot path: a DELETE on every
 * booking would be a second write for a table nobody reads twice. Two days
 * rather than one, so the daily window is never swept while it is still in use.
 */
async function sweepOldCounters(sql) {
  const rows = await withNewSchema(() => sql`
    DELETE FROM rate_limit WHERE window_at < now() - interval '2 days' RETURNING 1`);
  return rows.length;
}

// IP limits alone allow different callers to flood one inbox. Share this
// recipient limit between phone and email lookups; never store raw addresses.
// Unlike booking admission, email sending fails closed if counting fails.
async function allowBookingEmail(email) {
  const key = require('crypto').createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  try {
    const sql = db();
    const [hour, day] = await Promise.all([
      bump(sql, `booking-email:h:${key}`, 3600),
      bump(sql, `booking-email:d:${key}`, 86400)
    ]);
    return hour <= 3 && day <= 6;
  } catch (err) {
    console.warn('[mail] booking email limit unavailable');
    return false;
  }
}

module.exports = { tooMany, forget, sweepOldCounters, callerKey, RULES, allowBookingEmail,
                   isBlocked, recordFailure };
