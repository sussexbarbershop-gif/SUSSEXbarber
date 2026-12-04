const {canonical: canonicalPhone} = require('../../assets/phone');
/**
 * The database, and the shape the site expects to read it in.
 *
 * Neon's driver talks SQL over HTTPS rather than holding a socket open, which
 * is what makes it usable from a function that may only live for 200ms. No
 * pool to warm, nothing to close.
 *
 * Times come back as 'HH:MM:SS' and dates as 'YYYY-MM-DD' — both already the
 * strings the front end wants, which is the whole reason for typed columns.
 * Sheets handed back a Date for a cell reading "10:00" and a string for the
 * same cell in the next row; formatClock() existed to paper over that.
 */

const { neon } = require('@neondatabase/serverless');

let cachedSql = null;

/** The query function. Tagged template — parameters are never interpolated. */
function db() {
  if (cachedSql) return cachedSql;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set. Add it in Vercel > Settings > Environment Variables.');
  }
  cachedSql = neon(url);
  return cachedSql;
}

/**
 * The parts of the schema that arrived after the database was already in use,
 * added on demand.
 *
 * `CREATE TABLE IF NOT EXISTS` does nothing whatsoever to a table that already
 * exists, so re-running db/schema.sql does not add a column to a live
 * database. The statements to do that are at the foot of that file — but "the
 * shop must remember to run some SQL before the next deploy or bookings stop"
 * is not a deployment step, it is a trap.
 *
 * So the code repairs the shape itself, and only when it finds it wrong: the
 * normal path runs no extra query at all. `withNewSchema` catches the two
 * errors Postgres raises for a column or a table that is not there, runs the
 * statements, and tries again. Every one of them is IF NOT EXISTS, so a second
 * process racing this does no harm.
 */
let schemaEnsured = null;

// Adding a duration column is not enough: a database that has it but lacks
// the exclusion constraint would still accept two simultaneous overlaps.
// Cache only a successful check. The migration is serialized across cold
// functions, and refuses existing conflicts instead of rewriting bookings.
let bookingProtection = null;
async function ensureBookingProtection() {
  if (!bookingProtection) {
    bookingProtection = (async () => {
      const sql = db();
      const rows = await sql`SELECT 1 FROM pg_constraint
        WHERE conrelid = 'bookings'::regclass AND conname = 'bookings_no_overlap'`;
      if (rows.length) return;
      await sql`DO $$
        BEGIN
          PERFORM pg_advisory_xact_lock(73021, 2046);
          ALTER TABLE bookings ADD COLUMN IF NOT EXISTS duration_min integer
            NOT NULL DEFAULT 30 CHECK (duration_min > 0);
          CREATE EXTENSION IF NOT EXISTS btree_gist;
          IF NOT EXISTS (SELECT 1 FROM pg_constraint
            WHERE conrelid = 'bookings'::regclass AND conname = 'bookings_no_overlap') THEN
            ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap
              EXCLUDE USING gist (
                barber WITH =,
                tsrange(booked_on + booked_at,
                  booked_on + booked_at + duration_min * interval '1 minute', '[)') WITH &&
              ) WHERE (status = 'active' AND barber <> '');
          END IF;
        END $$`;
    })();
    bookingProtection.catch(() => { bookingProtection = null; });
  }
  return bookingProtection;
}

function ensureSchema() {
  if (!schemaEnsured) {
    const sql = db();
    schemaEnsured = (async () => {
      // Whether a barber has a card on the website. Not whether they can be
      // booked — see the note in db/schema.sql.
      await sql`ALTER TABLE barbers ADD COLUMN IF NOT EXISTS on_team boolean NOT NULL DEFAULT true`;
      // Existing named bookings must never be inferred to be flexible.
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS flexible boolean NOT NULL DEFAULT false`;
      // Lost-response retries share one unique key; NULL preserves old rows.
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_key uuid`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_hash text`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS bookings_request_key ON bookings (request_key)`;
      // Additive only: legacy phone text and customer links are never rewritten.
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS phone_e164 text`;
      await sql`CREATE INDEX IF NOT EXISTS bookings_by_e164 ON bookings (phone_e164, booked_on)`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'web'`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS lang text NOT NULL DEFAULT 'en'`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminded_at timestamptz`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_asked_at timestamptz`;
      await sql`CREATE TABLE IF NOT EXISTS rate_limit (
                  bucket    text NOT NULL,
                  window_at timestamptz NOT NULL,
                  hits      integer NOT NULL DEFAULT 0,
                  PRIMARY KEY (bucket, window_at))`;
      await sql`CREATE INDEX IF NOT EXISTS rate_limit_sweep ON rate_limit (window_at)`;

      // When each round of the reminder last actually ran, whoever set it off.
      // One row per job, so the table never grows. See claimJobRun().
      await sql`CREATE TABLE IF NOT EXISTS job_runs (
                  job    text PRIMARY KEY,
                  ran_at timestamptz NOT NULL DEFAULT now())`;

      // New customers use e164: keys; old suffix keys remain untouched.
      // See db/schema.sql for what it is for; the short version is that a
      // discount or a loyalty count is a fact about a customer, and the diary
      // can only answer questions about bookings.
      await sql`CREATE TABLE IF NOT EXISTS customers (
                  id         integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
                  phone_key  text NOT NULL UNIQUE,
                  name       text NOT NULL DEFAULT '',
                  email      text NOT NULL DEFAULT '',
                  note       text NOT NULL DEFAULT '',
                  first_seen timestamptz NOT NULL DEFAULT now(),
                  last_seen  timestamptz NOT NULL DEFAULT now())`;
      await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS customer_id integer`;
      await ensureBookingProtection();
      await sql`CREATE INDEX IF NOT EXISTS bookings_by_customer ON bookings (customer_id)`;

      // Do not backfill customer links: old phone numbers can be placeholders.
      // Existing links stay intact; only new bookings resolve canonical customers.
    })();
    // A failure must not be remembered as a success. Clearing it means the
    // next request tries again rather than every request after a blip
    // resolving instantly against a rejected promise.
    schemaEnsured.catch(() => { schemaEnsured = null; });
  }
  return schemaEnsured;
}

/**
 * 42703 is undefined_column, 42P01 undefined_table. The text is checked too:
 * some drivers hand back the message without the code.
 */
const isMissingSchema = err =>
  ['42703', '42P01'].includes(String((err && err.code) || '')) ||
  /(column|relation) .* does not exist/i.test(String((err && err.message) || ''));

/** Run a query; if it fails only because the schema is behind, catch up and retry once. */
async function withNewSchema(run) {
  try {
    return await run();
  } catch (err) {
    if (!isMissingSchema(err)) throw err;
    console.warn('[db] bringing the schema up to date; this database was behind');
    await ensureSchema();
    return await run();
  }
}

/**
 * Ask for the right to run a job, and get it only if nobody has recently.
 *
 * This is what lets the site stand in for the clock. GitHub disables a
 * scheduled workflow in a repository with no activity for sixty days, and a
 * shop that is running well does not push code — so the reminders were always
 * going to stop on a date nobody had written down, and start again only when
 * somebody noticed and pressed a button. That is not a schedule, it is a
 * countdown.
 *
 * So an ordinary request from an ordinary visitor can also set the round off.
 * The whole decision is this one statement, and it matters that it is one:
 * the UPDATE is conditional, so of ten requests arriving together exactly one
 * gets a row back and nine get nothing. Reading the time and then writing it
 * would let all ten through, and ten rounds at once is ten times the chance
 * of sending somebody two emails.
 *
 * `minutes` is the age that counts as stale. While GitHub is running every
 * fifteen minutes the row is never that old and this never fires once — the
 * fallback costs nothing until the day it is the only thing left.
 */
async function claimJobRun(job, minutes) {
  const sql = db();
  const rows = await withNewSchema(() => sql`
    INSERT INTO job_runs (job, ran_at) VALUES (${job}, now())
    ON CONFLICT (job) DO UPDATE SET ran_at = now()
     WHERE job_runs.ran_at < now() - make_interval(mins => ${minutes})
    RETURNING job`);
  return rows.length > 0;
}

/**
 * How long a round has been silent, in minutes, or null if it has never run.
 *
 * Read rather than assumed, because the schedule is not what it looks like.
 * nudge.yml asks GitHub for forty-eight runs a day; measured across a week it
 * started between six and eleven times, with gaps from fifty-four minutes to
 * just under three hours. Anything deciding how far ahead to look has to know
 * which of those it is dealing with, and this row is the only thing that does.
 *
 * Read before the claim, not after: claimJobRun() sets ran_at to now() in the
 * act of winning, so by the time a round is running the answer has been
 * overwritten by the round itself.
 */
async function minutesSinceJobRun(job) {
  const sql = db();
  const rows = await withNewSchema(() => sql`
    SELECT extract(epoch FROM now() - ran_at) / 60 AS minutes
      FROM job_runs WHERE job = ${job}`);
  const minutes = rows.length ? Number(rows[0].minutes) : NaN;
  return Number.isFinite(minutes) ? minutes : null;
}

/** Record that a round ran, however it was set off. Never refused. */
async function markJobRun(job) {
  const sql = db();
  await withNewSchema(() => sql`
    INSERT INTO job_runs (job, ran_at) VALUES (${job}, now())
    ON CONFLICT (job) DO UPDATE SET ran_at = now()`);
}

/**
 * The key the cancel links in emails are signed with.
 *
 * Made once, on the first booking that needs one, and left alone after that.
 * It lives in the settings table rather than in the environment for one
 * reason: an environment variable is something a person edits, and the first
 * version of this signed with ADMIN_PASSWORD — so the day the panel password
 * was changed, every cancel button in every confirmation already sent stopped
 * working, silently, with no way for anybody to find out. A key nobody has a
 * reason to touch does not have that failure.
 *
 * Cached per process, because it is read on every booking and every click of
 * a cancel link and routine edits must never change it. A deliberate security
 * rotation must also replace those cached copies; see MIGRATION.md.
 *
 * `ON CONFLICT DO NOTHING` then read back, rather than read-then-write: two
 * bookings arriving together would otherwise each make a key and the second
 * would overwrite the first, invalidating a link sent a moment earlier.
 */
let cancelKey = null;

async function getCancelKey() {
  if (cancelKey) return cancelKey;
  const sql = db();
  const fresh = require('crypto').randomBytes(32).toString('hex');
  await sql`
    INSERT INTO settings (key, value) VALUES ('cancel_key', ${fresh})
    ON CONFLICT (key) DO NOTHING`;
  const rows = await sql`SELECT value FROM settings WHERE key = 'cancel_key'`;
  cancelKey = String((rows[0] || {}).value || '');
  return cancelKey;
}

/** 'HH:MM:SS' or 'HH:MM' -> 'HH:MM'. Postgres returns seconds; nobody wants them. */
function hhmm(value) {
  if (!value) return '';
  return String(value).slice(0, 5);
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
                       'Friday', 'Saturday'];
const WEEKDAY_NL = ['Zondag', 'Maandag', 'Dinsdag', 'Woensdag', 'Donderdag',
                    'Vrijdag', 'Zaterdag'];

/** ISO weekday (1 = Monday) -> the index the site's arrays use (0 = Sunday). */
const isoToIndex = iso => (Number(iso) === 7 ? 0 : Number(iso));
const indexToIso = idx => (Number(idx) === 0 ? 7 : Number(idx));

/**
 * Everything the site needs to render itself, in one round trip.
 *
 * Seven queries, run together. Against Sheets this was seven sheet reads that
 * took twenty seconds between them, which is why there was a two-minute cache
 * in front of it and why the owner had to wait for their own edits to appear.
 * There is no cache here: the queries are indexed and the whole thing is a few
 * milliseconds, so what the owner saves is what the next visitor sees.
 */
async function readConfig() {
  const sql = db();
  // The first request at/after launch consumes the one-time opening before
  // either the public form or booking validation reads the switch. No cron,
  // visitor clock or open personal computer is needed.
  await withNewSchema(() => require('./booking-opening').apply(sql));

  // Wrapped, and this is the lesson from adding on_team: the column went into
  // the schema file and into ensureSchema, and this read still went straight
  // at the database and threw 42703 on a deployment whose migration had not
  // run yet. Every other reader on the site is wrapped; this one — the widest
  // of them, the one the whole page is built from — was not, so the config
  // answered 500 and the site fell back to its defaults.
  const [settingsRows, barberRows, galleryRows, serviceRows, hourRows,
         barberHourRows, timeOffRows] = await withNewSchema(() => Promise.all([
    sql`SELECT key, value FROM settings`,
    sql`SELECT id, name, image_url, on_team FROM barbers ORDER BY position, id`,
    sql`SELECT image_url FROM gallery ORDER BY position, id`,
    sql`SELECT id, name_en, name_nl, price, duration_min FROM services ORDER BY position, id`,
    sql`SELECT weekday, is_open, opens_at, closes_at FROM shop_hours`,
    sql`SELECT b.name, h.weekday, h.working, h.starts_at, h.ends_at,
               h.break_start, h.break_end
          FROM barber_hours h JOIN barbers b ON b.id = h.barber_id`,
    // to_char, not the raw date column. The driver hands a `date` back as a
    // JavaScript Date, and String()ing that gives
    // "Fri Aug 07 2026 00:00:00 GMT+0000 (Coordinated Universal Time)" —
    // which the site compares against 'YYYY-MM-DD' strings and never matches.
    sql`SELECT b.name, to_char(t.starts_on, 'YYYY-MM-DD') AS starts_on,
               to_char(t.ends_on, 'YYYY-MM-DD') AS ends_on, t.note
          FROM time_off t JOIN barbers b ON b.id = t.barber_id`
  ]));

  const settings = {};
  // Both getConfig and getSettings are public. Returning every row here used
  // to hand visitors the key for signing any booking's cancel link. Keep it
  // out of the shared config, including the panel's copy; only getCancelKey()
  // may supply it to server code that signs or verifies a link.
  settingsRows.filter(r => r.key !== 'cancel_key' && r.key !== 'barber_special_hours' && r.key !== 'booking_launch_2026_11_01' && r.key !== 'booking_launch_2026_12_01' && r.key !== 'booking_launch_2027_01_01')
    .forEach(r => { settings[r.key] = r.value; });

  // The shop is described a day at a time, and a missing row means closed
  // rather than an absent day — the front end looks days up by name.
  const hoursByIndex = {};
  hourRows.forEach(r => { hoursByIndex[isoToIndex(r.weekday)] = r; });
  const hours = WEEKDAY_NAMES.map((day, i) => {
    const row = hoursByIndex[i];
    return {
      day,
      dayNL: WEEKDAY_NL[i],
      open: row ? row.is_open === true : false,
      from: row ? hhmm(row.opens_at) : '',
      to: row ? hhmm(row.closes_at) : ''
    };
  });

  const barberHours = {};
  barberHourRows.forEach(r => {
    if (!barberHours[r.name]) barberHours[r.name] = [];
    barberHours[r.name].push({
      day: WEEKDAY_NAMES[isoToIndex(r.weekday)],
      working: r.working === true,
      from: hhmm(r.starts_at),
      to: hhmm(r.ends_at),
      breakFrom: hhmm(r.break_start),
      breakTo: hhmm(r.break_end)
    });
  });

  return {
    settings,
    bookingOpening: require('./booking-opening').describe(settingsRows),
    specialHoursRevision: require('./special-hours').revision(settingsRows.find(r=>r.key==='barber_special_hours')?.value),
    specialHours: require('./special-hours').parse(settingsRows.find(r=>r.key==='barber_special_hours')?.value).map(r=>({...r,barber:barberRows.find(b=>b.id===r.barberId)?.name})).filter(r=>r.barber),
    // onTeam decides the cards on the website and nothing else: every barber
    // here can still be booked, whatever it says. A database that predates the
    // column answers undefined, which reads as shown — the same as the default.
    barbers: barberRows.map(r => ({
      name: r.name,
      image: r.image_url || '',
      onTeam: r.on_team !== false
    })),
    gallery: galleryRows.map(r => r.image_url),
    services: serviceRows.map(r => ({
      id: r.id,
      nameEN: r.name_en,
      nameNL: r.name_nl || r.name_en,
      price: Number(r.price),
      duration: r.duration_min
    })),
    hours,
    barberHours,
    timeOff: timeOffRows.map(r => ({
      barber: r.name,
      from: r.starts_on,
      to: r.ends_on,
      note: r.note || ''
    }))
  };
}

/**
 * The same config, plus the plain list of names the rota logic works from.
 * Kept separate from readConfig() because the site does not need it — it reads
 * `barbers` for the cards — and the rota does not want the images.
 */
async function readRotaConfig() {
  const config = await readConfig();
  config.barberNames = config.barbers.map(b => b.name);
  // Who gets a booking that named nobody, in the shop's own order. A setting
  // rather than a column: it is a preference the owner changes now and then,
  // not a fact about a barber, and it must not disturb the order the cards
  // appear in on the booking form.
  config.barberPriority = String(config.settings.barber_priority || '')
    .split(',').map(n => n.trim()).filter(Boolean);
  return config;
}

/**
 * The customer a phone number belongs to, creating the row on first sight.
 *
 * Called on every booking. The name and email are refreshed each time, so a
 * customer who books again under a corrected spelling is not two people with
 * two half-histories — the diary still keeps exactly what was typed for each
 * appointment, which is the record that has to stay honest.
 *
 * ON CONFLICT rather than a SELECT and then an INSERT: two bookings from the
 * same new number arriving together would both find nothing and both insert,
 * and the second would fail on the unique index. This is one statement and the
 * database settles it.
 *
 * Returns the id, or null when there is no usable number — the caller stores
 * that as-is, because a booking without a customer is still a booking.
 */
async function customerFor({ phone, phoneCountry = 'NL', name, email }) {
  // A separate namespace prevents a new international customer from inheriting
  // a legacy suffix-based profile, whose original numbers may be placeholders.
  const number = canonicalPhone(phone, phoneCountry);
  const key = number ? 'e164:' + number : '';
  if (!key) return null;

  const sql = db();
  // Through withNewSchema, because on a database that predates this table the
  // first booking is what discovers it is missing. Without it the insert throws
  // undefined_table, addBooking sees an error it has no case for, and the
  // customer is told the booking failed — which it had not, it had not been
  // attempted. Every other query that touches a newer column already goes this
  // way; this one was written outside it.
  const rows = await withNewSchema(() => sql`
    INSERT INTO customers (phone_key, name, email)
    VALUES (${key}, ${String(name || '').trim()}, ${String(email || '').trim()})
    ON CONFLICT (phone_key) DO UPDATE
      SET name      = COALESCE(NULLIF(EXCLUDED.name, ''), customers.name),
          email     = COALESCE(NULLIF(EXCLUDED.email, ''), customers.email),
          last_seen = now()
    RETURNING id`);
  return rows.length ? rows[0].id : null;
}

module.exports = { db, customerFor, readConfig, readRotaConfig, hhmm, isoToIndex, indexToIso,
                   WEEKDAY_NAMES, WEEKDAY_NL,
                   ensureSchema, ensureBookingProtection, withNewSchema, isMissingSchema,
                   claimJobRun, markJobRun, minutesSinceJobRun, getCancelKey };
