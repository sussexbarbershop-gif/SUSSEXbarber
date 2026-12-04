const { createHash } = require('node:crypto');
const {canonical: canonicalPhone, legacyVariants} = require('../assets/phone');
/**
 * The whole backend, on one route.
 *
 * It kept the action-based protocol the Apps Script used — same POST bodies,
 * same response shapes — so the site and the panel only had to change one line
 * each: the address they call. Rewriting the storage and the client protocol
 * in one go would have meant a failure could be in either, and the booking
 * form is the thing that must not break.
 *
 * A GET now answers only two questions: the shop's configuration, and which
 * slots are taken on a given date. Everything that names a person is a POST,
 * so no customer's number ends up in a URL.
 *
 * Environment (Vercel > Settings > Environment Variables):
 *   DATABASE_URL           the Neon connection string
 *   ADMIN_PASSWORD         the panel password
 *   NOTIFY_EMAIL           where booking notifications go
 *   BREVO_API_KEY          without it, or RESEND_API_KEY, no email is sent
 *   MAIL_FROM              the From: address; must be the verified sender
 *   BLOB_READ_WRITE_TOKEN  optional; needed only to upload images
 */

const { db, readConfig, readRotaConfig, indexToIso, WEEKDAY_NAMES,
        withNewSchema, customerFor, claimJobRun, minutesSinceJobRun,
        getCancelKey, ensureBookingProtection } = require('./_lib/db');
const rota = require('./_lib/rota');
const flexible = require('./_lib/flexible-bookings');
const { isAuthorized, isPinCorrect, isOwner, reportsPinIsSet, issueUnlockPass,
        UNLOCK_MINUTES, throttleFailedLogin, resetFailedLogins,
        cancelToken, bookingFromCancelToken } = require('./_lib/auth');
const { readReports } = require('./_lib/reports');
const { tooMany, forget, allowBookingEmail, isBlocked, recordFailure } = require('./_lib/limits');
const { sendBookingNotice, sendCustomerConfirmation, sendCancellationNotice,
        sendCustomerCancellation, sendCustomerBookings, isEmail } = require('./_lib/mail');

/**
 * Bumped when this file changes in a way the site depends on, and reported
 * with the config. The Apps Script needed this because it only reached the
 * site when someone pasted it in by hand; here a push deploys it, so this is
 * now just a quick way to confirm which version answered.
 */
const BACKEND_VERSION = '12-neon';

/**
 * Whether the website is taking bookings.
 *
 * Absent means no, and that is deliberate rather than tidy: this shipped on
 * the day the shop asked for the form to be closed, so a database that has
 * never heard of the setting is a database from before they opened it. The
 * panel writes 'yes' or 'no' explicitly from then on, and the key is in
 * KEPT_SETTINGS so a Website Text save cannot prune it back to absent.
 */
function bookingIsOpen(config) {
  const settings = (config && config.settings) || {};
  return String(settings.booking_open || '').trim().toLowerCase() === 'yes';
}

/**
 * The deploy that is answering, as a short commit.
 *
 * Empty when running anywhere that is not Vercel, and the clients treat an
 * empty one as "no opinion" rather than as a change — otherwise every local
 * run would tell every page it was out of date.
 */
const RELEASE = String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7);

/** The shop's clock, not the server's and not the visitor's. */
const SHOP_TZ = process.env.SHOP_TIMEZONE || 'Europe/Amsterdam';

/**
 * What day and time it is in the shop, whatever the server thinks.
 *
 * Vercel runs in UTC. The Apps Script ran in the project's own timezone, which
 * was Amsterdam, and every "is this in the past" check quietly depended on
 * that. Moving to UTC without this would push the notice cutoff an hour or two
 * out and start refusing slots that are perfectly bookable.
 */
function shopNow(at) {
  const now = at || new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: SHOP_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute)
  };
}

function json(res, body, status) {
  res.status(status || 200);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // The diary changes by the minute; a cached answer would offer a slot that
  // has just gone.
  res.setHeader('Cache-Control', 'no-store');
  res.send(JSON.stringify(body));
}

/**
 * The POST body, however it arrived.
 *
 * The front end sends JSON with a text/plain content type — a habit from the
 * Apps Script days, where it avoided a CORS preflight the script could not
 * answer. Vercel only parses application/json, so text/plain arrives as a
 * string and has to be parsed here. Left as is rather than changed on both
 * sides at once: one moving part at a time.
 */
function readBody(req) {
  const raw = req.body;
  if (raw == null) return {};
  if (typeof raw === 'object' && !Buffer.isBuffer(raw)) return raw;
  try { return JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)); }
  catch (err) { return {}; }
}

const trimmed = v => String(v == null ? '' : v).trim();

/** Legacy length guard only; identity matching never uses this suffix. */
const phoneKey = v => {
  const digits = trimmed(v).replace(/\D/g, '');
  return digits.length > 9 ? digits.slice(-9) : digits;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** How long every "my bookings" answer takes at least. See myBookings below. */
let lookupMinimumMs = 2000;

/**
 * A calendar date that exists. The pattern alone let 2026-02-31 through to
 * `::date`, where PostgreSQL threw and the visitor got "Something went wrong
 * on our side" instead of being told the date was not valid.
 */
const isRealDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/**
 * The owner's pages: the takings, the prices, the hours, the staff, the
 * booking editor. The panel password and the PIN (or a pass it bought).
 */
const OWNER_ACTIONS = ['reports', 'unlock', 'saveSpecialHours', 'saveCMS',
                       'uploadImage', 'uploadAppIcon',
                       'getBookingForEdit', 'editBookingSlots', 'updateBooking'];

/**
 * Every action that takes the panel password, in one list, so that a new one
 * cannot be added without its wrong guesses being counted. See isBlocked() in
 * limits.js for the bug this closed.
 */
const PANEL_ACTIONS = ['allBookings', 'runReminders', 'addBookingByShop', 'panelConfig']
  .concat(OWNER_ACTIONS);

/**
 * The shop's configuration, as an answer. `withPrivate` is for the signed-in
 * panel only: the public copy leaves out the reason typed against a barber's
 * time off, because "sick" or "hospital" next to a named member of staff is
 * personal data the website itself never shows, and getConfig is public.
 */
async function configAnswer(withPrivate) {
  const config = await readConfig();
  if (!withPrivate) {
    config.timeOff = (config.timeOff || []).map(({ note, ...rest }) => rest);
  }
  config.status = 'success';
  config.backendVersion = BACKEND_VERSION;
  // Which deploy this is. BACKEND_VERSION is bumped by hand and answers a
  // different question — "has the protocol changed" — so it stays at
  // 12-neon across a hundred fixes and cannot be used for this.
  //
  // Vercel sets the commit it built from on every deployment. A page that
  // has been open since before a deploy sees this change and knows its own
  // copy is stale, which is the only way it can know: the HTML is static, so
  // it cannot carry a version of its own without a build step.
  config.release = RELEASE;
  // The shop's date, so nothing downstream has to work it out from a device
  // clock. The panel was calling half past midnight in Amsterdam "yesterday",
  // which put the Today filter on the wrong day and marked tomorrow's
  // appointments as past.
  config.today = shopNow().date;
  return config;
}

/**
 * Did this request come from one of our own pages?
 *
 * A browser sets Origin on a cross-origin POST and Referer on a same-origin
 * one, and neither can be set by a page on another site — so this is a fair
 * test of "a visitor is reading the shop's website". It is not a fair test of
 * "a person is not lying to us": anyone writing the request by hand writes the
 * header too. Used only where forging it buys nothing worth having.
 */
function isOwnOrigin(req) {
  const headers = (req && req.headers) || {};
  const from = headers.origin || headers.referer || '';
  if (!from) return false;
  let host;
  try { host = new URL(from).host; } catch (err) { return false; }
  // The site answers on its own domain, on the vercel.app address, and on the
  // per-deployment previews.
  return host === headers.host ||
         host === 'sussexbarber.nl' ||
         /(^|\.)sussexbarber\.nl$/.test(host) ||
         /\.vercel\.app$/.test(host);
}

// ---------------------------------------------------------------------------

/**
 * The reminders' second clock: the shop's own visitors.
 *
 * Every reminder this shop sends is set off by a GitHub Actions schedule, and
 * GitHub disables a scheduled workflow in a repository that has seen no
 * activity for sixty days. A barber shop that is running well never pushes
 * code. So the reminders were always going to stop on a date nobody had
 * written down, and come back only once somebody noticed and pressed Enable.
 * The owner's answer to that was the right one: they should not have to.
 *
 * So the site stands in. A visitor loading the page is already talking to this
 * function; if the round is overdue, their request sets it off as well as
 * doing its own job. That needs no account, no token, no second service and
 * nothing that expires — the three things every other fix here would have
 * needed, and each of them is its own future morning of it not working.
 *
 * It was written as a sixty-day safety net and it is not one. That paragraph
 * above assumed GitHub honours the schedule it is given; measured across
 * 18-25 August, the workflow asked for forty-eight starts a day and got six to
 * eleven, with gaps of up to 176 minutes. So this is not a net for the day the
 * workflow is disabled — it is part of the ordinary path, most hours of most
 * days, and the assumption that it "never fires once" was simply wrong.
 *
 * It is left at thirty minutes all the same. Correctness does not rest here
 * any more: sendReminders() widens its window to match whatever silence it
 * finds, so a gap costs an early reminder rather than a missing one. What this
 * buys is freshness — a round every half hour while anybody is visiting keeps
 * reminders at the hour they were designed for — and each firing is paid for
 * by one visitor waiting on it, which is a reason to keep it modest.
 *
 * Four things keep it from costing much:
 *
 *   - It reads the row before claiming it. Not stale is one SELECT and out,
 *     which is the answer nearly every time it is asked.
 *   - Only inside the hours the workflow covers, so a visitor at midnight
 *     never pays for it and nobody is emailed at an hour they would mind.
 *   - At most one look per lambda per CHECK_EVERY, so a busy afternoon does
 *     not put a query on the end of every request.
 *   - claimJobRun() is a single conditional UPDATE, so ten requests at once
 *     produce one round, not ten.
 *
 * It is awaited rather than left running after the response. Work started and
 * not waited for on a serverless function is work that may be frozen halfway,
 * and half a round is emails sent with nothing recording that they were. One
 * request every half hour waits for a query that usually matches no rows;
 * that is the whole price.
 */
const STALE_MINUTES = 30;
const CHECK_EVERY_MS = 5 * 60 * 1000;
const COVERED_HOURS = [6, 17];           // UTC, matching .github/workflows/nudge.yml
let lastLookedAt = 0;

async function standInForTheClock() {
  const now = Date.now();
  if (now - lastLookedAt < CHECK_EVERY_MS) return;
  lastLookedAt = now;

  const hour = new Date(now).getUTCHours();
  if (hour < COVERED_HOURS[0] || hour > COVERED_HOURS[1]) return;

  try {
    // Read first. Two reasons, and the cheap one is not the important one:
    // nearly every check is "not stale", and a SELECT that finds a fresh row
    // is less work than an upsert that refuses one. The important one is that
    // claimJobRun() sets ran_at to now() in the act of winning, so this is the
    // last moment anybody can say how long the silence actually was — and the
    // round needs that number to decide how far ahead to look.
    const silentFor = await minutesSinceJobRun('soon');
    if (silentFor !== null && silentFor < STALE_MINUTES) return;
    // Still claimed, and still one conditional statement: ten requests can
    // arrive between the read and here, and only one of them may go on.
    if (!await claimJobRun('soon', STALE_MINUTES)) return;
    // Says the real number, because that number is the diagnosis. Thirty-five
    // is GitHub being GitHub; six hundred is a workflow that has been disabled
    // and nobody told. Null is a database that has never run one at all.
    console.warn('[daily] no reminder round in %s — the site is standing in. ' +
                 'Is the GitHub Actions workflow still enabled?',
                 silentFor === null ? 'this database\'s history'
                                    : `${Math.round(silentFor)} minutes`);
    const { runDailyJob } = require('./daily');
    console.log('[daily]', JSON.stringify(await runDailyJob('soon', silentFor)));
  } catch (err) {
    // Never the visitor's problem. They asked for opening hours.
    console.error('[daily] the stand-in round failed', err);
  }
}

module.exports = async function handler(req, res) {
  try {
    // Before the response, not after: see standInForTheClock(). It returns
    // immediately unless the reminders have actually stopped.
    if (req.method === 'GET') await standInForTheClock();
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'POST') return await handlePost(req, res);
    return json(res, { status: 'error', message: 'Method not allowed' }, 405);
  } catch (err) {
    console.error('[api]', err);
    // "Not set up yet" and "crashed" are different problems and the owner has
    // to be able to tell them apart. Naming a missing environment variable
    // gives an attacker nothing — they cannot set it — and saves the one
    // person who can from reading logs to find out.
    const missing = /is not set/.test(String(err.message || ''));
    return json(res, {
      status: 'error',
      message: missing ? err.message : 'Something went wrong on our side.'
    }, missing ? 503 : 500);
  }
};

// Reachable by the tests, which drive the real rules rather than a copy of
// them. Vercel only ever calls the default export above.
module.exports.refuseBooking = (config, payload, byShop) =>
  refuseBooking(config, payload, byShop);
module.exports.addBooking = (payload, res, byShop) => addBooking(payload, res, byShop);
module.exports.shopNow = shopNow;
module.exports.isOwnOrigin = isOwnOrigin;
// The tests shorten the booking-lookup floor so a suite of lookups does not
// sit for two seconds each; Vercel never calls this.
module.exports.setLookupMinimumMs = ms => { lookupMinimumMs = ms; };

// ---- GET ------------------------------------------------------------------

/**
 * The two questions a visitor's browser may ask: what the shop is, and which
 * slots on one date are already taken.
 *
 * Deliberately short. Anything naming a person is a POST, so no customer's
 * phone number is ever sitting in a URL, a browser history or a server log.
 */
async function handleGet(req, res) {
  const q = req.query || {};
  const action = trimmed(q.action);

  if (action === 'getConfig' || action === 'getSettings') {
    return json(res, await configAnswer(false));
  }

  // Availability for one date: the slots that are NOT bookable, which is what
  // the browser greys out.
  const dateParam = trimmed(q.date);
  if (dateParam) {
    if (!isRealDate(dateParam)) return json(res, []);
    const wanted = trimmed(q.barber);
    const sql = db();
    const [config, rows] = await Promise.all([
      readRotaConfig(),
      withNewSchema(() => sql`SELECT booked_at, barber, duration_min, id, flexible,
               extract(epoch FROM (booked_on + booked_at - ${dateParam}::date)) / 60 AS start_minute
           FROM bookings WHERE status = 'active'
             AND booked_on + booked_at < ${dateParam}::date + interval '1 day'
             AND booked_on + booked_at + duration_min * interval '1 minute' > ${dateParam}::date`)
    ]);

    const service = (config.services || []).find(s =>
      s.nameEN === trimmed(q.service) || s.nameNL === trimmed(q.service));
    const duration = Number(service && service.duration) || rota.SLOT_MINUTES;
    // An appointment occupies its whole saved interval. Grouping only by
    // start time offered 10:30 inside a 10:00–11:00 booking. Include the old
    // off-grid starts too, so an existing 10:15 booking blocks nearby chips.
    // Old tabs still have the pre-leave rota. Return blocked starts as well
    // as occupied starts, otherwise an empty answer makes a day off look free.
    const starts = new Set();
    for (let minute = 0; minute < 1440; minute += rota.SLOT_MINUTES) {
      starts.add(rota.minutesToLabel(minute));
    }
    rota.slotsForDate(config, dateParam, wanted, '', 0, duration).forEach(t => starts.add(t));
    rows.forEach(r => {
      const start = Number(r.start_minute ?? rota.parseClock(r.booked_at));
      if (start >= 0 && start < 1440) starts.add(rota.minutesToLabel(start));
    });
    const unavailable = [];
    starts.forEach(label => {
      const start = rota.clockToMinutes(label);
      const holders = rows.filter(r => {
        const heldStart = Number(r.start_minute ?? rota.parseClock(r.booked_at));
        return heldStart < start + duration &&
               heldStart + (Number(r.duration_min) || rota.SLOT_MINUTES) > start;
      }).map(r => r.barber);
      if (!(rows.some(r=>r.flexible===true)
        ? flexible.propose(config,dateParam,rows,label,duration,wanted,shopNow()).status==='available'
        : rota.isSlotFree(config, dateParam, label, holders, wanted, duration))) {
        unavailable.push(label);
      }
    });

    // Slots today that have already gone. The browser hides these itself, but
    // from the visitor's own clock — a phone set wrong, or a customer in
    // another timezone, would still be shown them.
    //
    // `past=1` leaves them in, for the panel: the shop is allowed to write
    // down an appointment that has already started, and greying out the whole
    // morning would make the one thing this is for impossible. It is not a
    // way in — nothing is written by a GET, and the write still checks the
    // password. All it discloses is which of this morning's slots had no
    // booking, which the shop window shows anyone walking past.
    const now = shopNow();
    if (dateParam === now.date && trimmed(q.past) !== '1') {
      const cutoff = now.minutes + rota.MIN_NOTICE_MINUTES;
      const day = rota.hoursForDay(config, dateParam);
      if (day && day.open === true) {
        const open = rota.parseClock(day.from);
        const close = rota.parseClock(day.to);
        if (open !== null && close !== null) {
          for (let t = open; t + rota.SLOT_MINUTES <= close; t += rota.SLOT_MINUTES) {
            if (t >= cutoff) break;
            const label = rota.minutesToLabel(t);
            if (unavailable.indexOf(label) === -1) unavailable.push(label);
          }
        }
      }
    }

    // `slots=1` asks for the times that exist as well as the ones that are
    // gone, and answers an object rather than a bare array so nothing that
    // reads the old shape has to change.
    //
    // The website works the first list out for itself — it has the opening
    // hours already and a round trip per calendar square would be absurd — and
    // rota-agreement.test.js exists to keep that copy honest against this one.
    // The panel does not get a copy. A third would be a third thing to keep in
    // step, and the failure when it drifts is silent: a time offered that the
    // server will refuse, discovered with a customer on the phone.
    if (trimmed(q.slots) === '1') {
      return json(res, {
        slots: rota.slotsForDate(config, dateParam, wanted,
                                 trimmed(q.past) === '1' ? '' : now.date, now.minutes, duration),
        unavailable
      });
    }

    return json(res, unavailable);
  }

  // Nothing else is public. A bare GET used to hand the whole diary — every
  // customer's name and number — to anyone with the URL, and the URL is in the
  // page source of a public website.
  return json(res, []);
}

// ---- POST -----------------------------------------------------------------

/**
 * Everything else, dispatched on `action`.
 *
 * Three levels of who may call what: open to anyone (booking, cancelling),
 * behind the panel password (the diary, the shop's content), and behind the
 * owner's PIN as well (the takings, the prices, the hours). Each handler
 * states its own; there is no table of permissions to fall out of step with
 * the code.
 */
async function handlePost(req, res) {
  const payload = readBody(req);

  // Both spellings settled here rather than at the two places that used to
  // read them. A missing action means a booking — the site has posted one that
  // way since the Apps Script — and `cancel` is the older name for
  // `cancelBooking`. Left as they were, the limiter below would have counted
  // `addBooking` and waved through the same request sent with no action at
  // all, which is a rate limit with the door held open beside it.
  let action = trimmed(payload.action) || 'addBooking';
  if (action === 'cancel') action = 'cancelBooking';

  // How much one address may do, counted in the database so it survives the
  // cold start that resets everything else. Only the four actions that need no
  // password are counted: the shop working the panel is signed in, and rate
  // limiting the people who run the shop is how a busy Saturday turns into a
  // panel that will not take a booking.
  //
  // First, before any of these does any work — a limit applied after the query
  // has already run has not saved the database anything.
  const enough = action === 'cancelBooking' && isAuthorized(payload) ? '' : await tooMany(req, action);
  if (enough) return json(res, { status: 'error', message: enough }, 429);

  // The panel password, checked once for every action that takes it, with
  // each wrong one counted in the database against the same allowance as the
  // sign-in form. A staff cancel carries the password too; a customer's
  // password-less cancel request is answered by cancelBooking() itself.
  const triesPassword = PANEL_ACTIONS.includes(action) ||
    (action === 'cancelBooking' && trimmed(payload.password) !== '');
  if (triesPassword) {
    if (await isBlocked(req, 'adminLogin')) {
      return json(res, { status: 'error', message: 'Too many attempts. Wait a while and try again.' }, 429);
    }
    if (!isAuthorized(payload)) {
      await recordFailure(req, 'adminLogin');
      await throttleFailedLogin();
      return json(res, { status: 'error', message: action === 'cancelBooking'
        ? 'Use the confirmation link sent to your registered email.' : 'Unauthorized' }, 401);
    }
  }

  if (action === 'adminLogin') {
    if (!process.env.ADMIN_PASSWORD) {
      return json(res, { status: 'error', message: 'No ADMIN_PASSWORD set on the server' });
    }
    if (isAuthorized(payload)) {
      resetFailedLogins();
      // The owner signing in correctly is not a suspect. Without this, a long
      // day of the shop opening the panel on the same wifi would eventually
      // reach a limit meant for somebody guessing.
      await forget(req, 'adminLogin');
      return json(res, { status: 'success' });
    }
    await throttleFailedLogin();
    return json(res, { status: 'error', message: 'Invalid username or password' });
  }

  if (action === 'allBookings') {
    if (!isAuthorized(payload)) {
      await throttleFailedLogin();
      return json(res, { status: 'error', message: 'Unauthorized' }, 401);
    }
    const sql = db();
    // No price. This is the diary, and everyone who works the diary signs in
    // with the same password; what the shop took is behind the PIN, in
    // reports. Nothing in the panel needs a price to run a day's work.
    //
    // created_at comes with it so the panel can put the booking that arrived
    // most recently at the top, which is the one nobody has seen yet.
    const rows = await withNewSchema(() => sql`
      SELECT id,
             to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
             booked_at, service, barber, customer_name, phone, phone_e164, email, source, duration_min, flexible,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
        FROM bookings WHERE status = 'active'
       ORDER BY booked_on, booked_at`);
    return json(res, rows.map(r => ({
      id: r.id,
      date: r.booked_on,
      time: rota.minutesToLabel(rota.parseClock(r.booked_at)),
      service: r.service,
      duration: r.duration_min,
      barber: r.barber,
      flexible: r.flexible===true,
      name: r.customer_name,
      phone: r.phone_e164 || r.phone,
      // Whether there is an address to reach them on, not the address itself.
      // The panel only needs to show whether a reminder can go out; handing
      // every customer's email to every screen the diary is open on is a
      // larger thing to leak than it looks, and nothing here uses it.
      hasEmail: !!String(r.email || '').trim(),
      source: r.source || 'web',
      bookedAt: r.created_at
    })));
  }

  // The configuration as the signed-in panel needs it: the public copy plus the
  // reasons typed against time off. The password was checked above. The panel
  // must read this one, not getConfig, or its next save would write the
  // public copy back and the reasons would be lost — saveCMS() also keeps a
  // stored reason whenever a row arrives without one, for an older panel tab.
  if (action === 'panelConfig') return json(res, await configAnswer(true));

  // One page view, counted.
  //
  // A GET that anybody could hold down: it was a public endpoint whose whole
  // job was to increment a number, so a loop could put the visit count into
  // the millions in an afternoon and the "visits that booked" figure with it.
  //
  // A POST from our own pages now. That does not make it unforgeable — a
  // header can be typed by anyone who wants to — but it stops crawlers, link
  // previewers and anything casual, which is what was actually inflating it.
  // The figure was never precise enough to defend harder than that.
  if (action === 'trackVisit') {
    if (!isOwnOrigin(req)) return json(res, { status: 'success', visits: null });
    const sql = db();
    const rows = await sql`
      INSERT INTO settings (key, value) VALUES ('visit_count', '1')
      ON CONFLICT (key) DO UPDATE
        SET value = (COALESCE(NULLIF(settings.value, '')::bigint, 0) + 1)::text
      RETURNING value`;
    return json(res, { status: 'success', visits: Number(rows[0].value) });
  }

  // Knowing a phone/email is not proof of ownership. Never return the diary
  // or cancel tokens here: send each list only to its stored email address.
  // The same reply covers missing/no-email bookings and delivery failures,
  // so a caller cannot enumerate customers from the response.
  if (action === 'myBookings') {
    // The words were the same for a match and a miss, but the time was not: a
    // number with bookings waited for the mail provider and answered a second
    // later than one without. That difference told a stranger whether a phone
    // number or address had an appointment coming up. Every answer now takes
    // at least as long as a send usually does.
    const started = Date.now();
    const minimumMs = lookupMinimumMs;
    const reply = {status:'success', message:'If matching bookings have a registered email, their details have been sent there. Check your inbox and spam folder. If nothing arrives, contact the shop.'};
    const answer = async () => {
      const wait = minimumMs - (Date.now() - started);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      return json(res, reply);
    };
    // Older tabs performed automatic lookups. Do not let those trigger mail
    // after deployment: only the new explicit request form sets this flag.
    if (payload.sendEmail !== true) return json(res, {status:'error',message:'Please refresh the website to request your bookings by email.'},409);
    const identifier = trimmed(payload.identifier || payload.phone || payload.email);
    const email = identifier.includes('@') ? identifier.toLowerCase() : '';
    const key = email ? '' : phoneKey(identifier);
    const international = email ? '' : canonicalPhone(identifier, payload.phoneCountry || 'NL');
    const variants = legacyVariants(international);
    // Unknown legacy inputs can only match their entire digits, never a suffix.
    if (!international && !email) variants.push(identifier.replace(/\D/g, ''));
    if (identifier.length > 254 || (email ? !isEmail(email) : key.length < 6)) return await answer();
    const sql = db();
    const today = shopNow().date;
    const rows = await withNewSchema(() => sql`
      SELECT id, to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
             booked_at, service, barber, customer_name, email, lang, flexible
        FROM bookings
       WHERE ((${email} <> '' AND lower(trim(email)) = ${email}) OR
              (${key} <> '' AND (phone_e164 = ${international} OR
                (phone_e164 IS NULL AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY(${variants}::text[])))))
         AND status = 'active' AND booked_on >= ${today}
       ORDER BY booked_on, booked_at`);
    const groups = new Map();
    for (const row of rows) {
      const to = trimmed(row.email).toLowerCase();
      if (!isEmail(to)) continue;
      if (!groups.has(to)) groups.set(to, []);
      groups.get(to).push(row);
    }
    if (groups.size) {
      const secret = await getCancelKey();
      const config = await readConfig();
      await Promise.allSettled([...groups].map(async ([to, list]) => {
        if (!await allowBookingEmail(to)) return;
        const delivered = await sendCustomerBookings(to, list.map(r => ({
          date:r.booked_on, time:rota.minutesToLabel(rota.parseClock(r.booked_at)),
          service:r.service, barber:r.barber, flexible:r.flexible===true, lang:r.lang,
          cancelToken:cancelToken(r.id, secret)
        })), config);
        if (!delivered) console.warn('[mail] booking list delivery failed');
      }));
    }
    return await answer();
  }

  if (action === 'addBooking') return await addBooking(payload, res, false);

  // The shop writing a booking down itself — someone on the phone, or standing
  // at the counter.
  //
  // The panel password, not the PIN. Taking a booking *is* the work: a barber
  // who answers the phone has to be able to write it in, and putting the
  // owner's PIN in front of that would mean ringing the owner to book a
  // haircut. The PIN guards what the shop *is* — its prices, its hours, its
  // takings — not its diary.
  //
  // Everything below this line is the same code the public form runs: the
  // rota, the one-chair index, the shop's own order for a booking that names
  // nobody, the service list the price is read from. Only the two rules that
  // exist because the form is public and anonymous are lifted, and
  // refuseBooking says why at each of them. A second way to write a row would
  // have been a second set of rules to keep in step, and they would not have
  // stayed in step.

  // The reminders, run off the panel being open.
  //
  // They are meant to come from a scheduler, and the scheduler is the part
  // that does not work. GitHub Actions runs this every quarter of an hour on
  // paper; in practice it did not run once in twelve hours across two
  // schedules, which is behaviour GitHub documents rather than a fault — the
  // schedule event "can be delayed during periods of high load" and at peak
  // times "may not run at all". For something that has to happen an hour
  // before an appointment, best-effort is not a schedule.
  //
  // So the panel carries it as well. That is not a workaround dressed up: the
  // panel is open behind the counter through exactly the hours reminders are
  // wanted, and a shop with nobody looking at the diary has no appointments
  // to remind anybody about. The two triggers are independent and neither
  // knows about the other; whichever arrives first does the work, and the
  // second finds the rows already marked and sends nothing.
  //
  // The panel password, not CRON_SECRET: the browser must never hold that,
  // and this action can do nothing the panel cannot already do.
  if (action === 'runReminders') {
    if (!isAuthorized(payload)) {
      await throttleFailedLogin();
      return json(res, { status: 'error', message: 'Unauthorized' }, 401);
    }
    const { runDailyJob } = require('./daily');
    const result = await runDailyJob('soon');
    return json(res, Object.assign({ status: 'success' }, result));
  }
  if (action === 'addBookingByShop') {
    if (!isAuthorized(payload)) {
      await throttleFailedLogin();
      return json(res, { status: 'error', message: 'Unauthorized' }, 401);
    }
    return await addBooking(payload, res, true);
  }

  if (action === 'cancelBooking') return await cancelBooking(payload, res);

  // The link in a confirmation email, in two halves.
  //
  // It is two and not one because of what reads email before a person does.
  // Antivirus gateways, link scanners and inbox previewers fetch every URL in
  // a message to see where it goes — so a link that cancelled on being opened
  // would cancel appointments that nobody ever clicked, and the customer would
  // arrive to find their slot gone. `lookupCancel` only reads, `cancelByLink`
  // only acts, and nothing acts until somebody presses a button on a page.
  if (action === 'lookupCancel') return await lookupCancel(payload, res);
  if (action === 'cancelByLink') return await cancelByLink(payload, res);

  // The takings. Behind the panel password and a second PIN, because the
  // people who use the panel to run the diary are not necessarily the person
  // who is allowed to see what the shop earned.
  // Everything below is the owner's, not the floor's: the takings, the prices,
  // the opening hours, the staff. Whoever holds the panel password can run the
  // diary; changing what the shop *is* takes the PIN as well.
  //
  // Enforced here and not by hiding the pages. The panel could hide every one
  // of them and a hand-written request would still have saved a new price
  // list, because the only thing that had ever been checked was the password
  // every barber knows.
  if (OWNER_ACTIONS.includes(action)) {
    if (!isAuthorized(payload)) {
      await throttleFailedLogin();
      return json(res, { status: 'error', message: 'Unauthorized' }, 401);
    }
    if (!reportsPinIsSet()) {
      return json(res, {
        status: 'error',
        message: 'No REPORTS_PIN set on the server. Add it in Vercel > Settings > Environment Variables.'
      }, 503);
    }
    // A PIN typed in is a guess, and is counted. An unlock pass is signed
    // and cannot be guessed, so presenting one that has run out is not.
    //
    // The delay below was all there was, and it is per process: parallel
    // requests each wait their own few seconds side by side, so a four-digit
    // PIN fell to anyone holding the panel password — every barber — in
    // minutes. The database count is what actually stops that.
    const guessed = trimmed(payload.pin) !== '';
    if (guessed && await isBlocked(req, 'ownerPin')) {
      return json(res, {
        status: 'error', locked: true,
        message: 'Too many wrong PINs. Wait a while and try again.'
      }, 429);
    }
    if (!isOwner(payload)) {
      if (guessed) await recordFailure(req, 'ownerPin');
      // `locked` tells the panel this was the PIN and not the password, so it
      // can put the keypad back up rather than sending the owner to sign in
      // again for a session that has not expired.
      await throttleFailedLogin('pin');
      return json(res, {
        status: 'error', locked: true,
        message: 'That PIN is not right, or ten minutes have passed. Enter it again.'
      }, 401);
    }
  }

  // The PIN, traded for a pass that lasts ten minutes, so the owner is not
  // typing it again between the opening hours and the price list.
  if (action === 'unlock') {
    const { pass, until } = issueUnlockPass();
    return json(res, { status: 'success', unlockPass: pass, until, minutes: UNLOCK_MINUTES });
  }

  if (action === 'reports') {
    // months is 1, 3, 6 or 12; anything else falls back to 12 rather than
    // being refused. It comes from a dropdown, not from a person typing.
    const report = await withNewSchema(() => readReports(db(), shopNow().date, payload.months));
    return json(res, Object.assign({ status: 'success' }, report));
  }

  if (['getBookingForEdit', 'editBookingSlots', 'updateBooking'].includes(action)) {
    return json(res, await require('./_lib/booking-edit').handle(action, payload, shopNow()));
  }

  if (action === 'uploadImage') return await uploadImage(payload, res);
  if (action === 'uploadAppIcon') return await uploadAppIcon(payload, res);

  if (action === 'saveSpecialHours') return json(res,await require('./_lib/special-hours').save(payload,shopNow()));
  if (action === 'saveCMS') return await saveCMS(payload, res);

  return json(res, { status: 'error', message: 'Unknown action' });
}

// ---- Booking --------------------------------------------------------------

/**
 * Why this booking cannot be accepted, or '' when it can.
 *
 * Checked here and not only in the browser: the form is public, so nothing is
 * enforced until the server says so.
 */
/**
 * How many appointments one phone number may hold at once.
 *
 * The form is public and asks for nothing but a name and a number, so there is
 * nothing between it and a script that fills the diary for a month. A real
 * customer books one haircut, occasionally two; ten is far past anything the
 * shop would see and still far short of a day's work to fill.
 */
const MOST_PER_CUSTOMER = 10;

/**
 * Why this booking cannot be accepted, or '' when it can.
 *
 * Every rule the site has about *whether* an appointment may exist lives here,
 * in the order a person would check them: is it a real date, is it in the past,
 * is the shop open, is that barber working, has this number booked too often,
 * is the chair still free. The browser checks the same things to grey out what
 * it offers — this is the copy that decides, because the form is public and
 * anything reaching it may have been written by hand.
 *
 * `byShop` lifts exactly two of them, and only because they exist to protect
 * the public form: the fifteen-minute notice, so "can you do half past, it's
 * twenty past" works at the counter, and the per-number limit, whose own
 * refusal tells the customer to phone the shop.
 */
async function refuseBooking(config, payload, byShop, duration = rota.SLOT_MINUTES) {
  const date = trimmed(payload.date);
  const time = trimmed(payload.time);

  // Online booking not open yet.
  //
  // The shop is listed on Google Maps before it is ready to take appointments
  // through the website, and people were already arriving and booking. Hiding
  // the form would not have stopped that: a form is markup, and the address it
  // posts to is public. This is the line that actually refuses.
  //
  // Not for the shop's own bookings. The panel takes appointments over the
  // phone through the same code with byShop set, and that has to keep working
  // — the whole reason for closing the public form is that the shop is taking
  // them another way for now.
  if (!byShop && !bookingIsOpen(config)) {
    return 'Online booking is not open yet. Please call the shop and we will book you in.';
  }

  if (!date || !time) return 'Please choose a date and a time';
  if (!isRealDate(date)) return 'That date is not valid';

  const minutes = rota.clockToMinutes(time);
  if (minutes === null) return 'That time is not valid';

  const name = trimmed(payload.name);
  const phone = trimmed(payload.phone);
  if (!name) return 'Please give a name for the booking';
  const international = canonicalPhone(phone, payload.phoneCountry || 'NL');
  if (!international) return 'Please enter a complete phone number and choose its country code';
  const variants = legacyVariants(international);
  if (name.length > 100 || phone.length > 40) return 'That name or number is too long';

  // Optional, but a typo is worse than leaving it blank: the booking would be
  // taken, the confirmation would silently never arrive, and the customer
  // would be waiting for one.
  const email = trimmed(payload.email);
  if (email) {
    if (email.length > 254) return 'That email address is too long';
    if (!EMAIL_RE.test(email)) {
      return 'That email address does not look right. Leave it blank if you prefer.';
    }
  }

  const now = shopNow();
  if (date < now.date) return 'That date has already passed';
  // Fifteen minutes' notice is for the public form, where nobody is in the
  // room. The shop taking a booking is: the customer is on the phone or at the
  // counter, and "can you do half past, it's twenty past now" is the ordinary
  // case. Refusing that would send them back to writing it on paper, which is
  // the whole problem this is here to fix.
  //
  // Earlier today is allowed too, for the same reason — a walk-in written down
  // after they have left is still a row the takings should have.
  if (!byShop && date === now.date && minutes < now.minutes + rota.MIN_NOTICE_MINUTES) {
    return 'That time has passed. Please choose a later one.';
  }

  // '' from here on means nobody was asked for. 'Any' used to slip past this
  // check and then be stored as though it were somebody's name.
  const wanted = normaliseBarber(payload.barber);
  if (wanted) {
    if (config.barberNames.indexOf(wanted) === -1) return 'We have no barber by that name';
    if (rota.isBarberOnLeave(config, wanted, date)) return wanted + ' is away on that date';
    if (!rota.isBarberWorkingAt(config, wanted, date, minutes, duration)) {
      return wanted + ' does not work at that time';
    }
  }

  const sql = db();
  const [held, mine] = await Promise.all([
    withNewSchema(() => sql`SELECT barber FROM bookings
         WHERE status = 'active'
           AND booked_on + booked_at < ${date}::date + ${rota.minutesToClock(minutes)}::time
                                        + ${duration} * interval '1 minute'
           AND booked_on + booked_at + duration_min * interval '1 minute'
                 > ${date}::date + ${rota.minutesToClock(minutes)}::time`),
    withNewSchema(() => sql`SELECT count(*) AS held FROM bookings
         WHERE (phone_e164 = ${international} OR
           (phone_e164 IS NULL AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY(${variants}::text[])))
           AND status = 'active' AND booked_on >= ${now.date}`)
  ]);

  // The limit exists because the form is public and anonymous. It says so in
  // its own refusal — "please call us to add another" — and the shop is what
  // the customer reaches when they do. Enforcing it against the shop as well
  // would make that sentence a lie.
  if (!byShop && Number(mine[0].held) >= MOST_PER_CUSTOMER) {
    return 'That number already has several appointments booked. Please call us to add another.';
  }

  // Told apart from a slot that is merely full, because they are two different
  // things to be told. On the public form both read as "pick another time" and
  // that was near enough; the shop typing a booking in needs to know whether
  // it is chasing a free chair or a day nobody works.
  if (rota.barbersWorkingAt(config, date, minutes, duration).length === 0) {
    return 'Nobody is working at that time';
  }

  if (!rota.isSlotFree(config, date, time, held.map(r => r.barber), wanted, duration)) {
    const dayRows=await flexible.readDay(sql,date);
    if(dayRows.some(r=>r.flexible===true) && flexible.propose(config,date,dayRows,time,duration,wanted,now).status==='available') return '';
    return byShop
      ? 'Every chair at that time is taken'
      : 'Someone else booked that time while you were filling this in. Please choose another.';
  }
  return '';
}

/**
 * Take a booking, or explain why not.
 *
 * The order matters: refuse, write, then email. Nothing is sent before the row
 * exists, and nothing about the row depends on the sending working — a bounced
 * address must not turn a confirmed appointment into an error on the customer's
 * screen.
 */
// Bind the opaque retry key to the original input, never to current prices or
// rota. A replay remains recognisable after admin edits, but cannot expose a
// different customer's result or resurrect a cancelled appointment.
function bookingRequest(payload, byShop) {
  if (!payload.requestKey || byShop) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.requestKey)) throw new Error('Invalid booking request key');
  const input = ['date','time','service','barber','name','phone','phoneCountry','email','lang'].map(k => trimmed(payload[k]));
  return {key:payload.requestKey, hash:createHash('sha256').update(JSON.stringify(input)).digest('hex')};
}
async function replayBooking(sql, request) {
  if (!request) return null;
  const rows = await withNewSchema(() => sql`SELECT request_hash, status, barber, duration_min, flexible FROM bookings WHERE request_key = ${request.key}::uuid`);
  if (!rows.length) return null;
  const row=rows[0];
  if (row.request_hash !== request.hash) return {status:'error', message:'This request belongs to different booking details. Please start a new booking.'};
  if (row.status !== 'active') return {status:'error', message:'This appointment has already been cancelled. Please start a new booking.'};
  return {status:'success', message:'Booking added', barber:row.flexible ? rota.ANY_BARBER : row.barber, duration:row.duration_min};
}
async function addBooking(payload, res, byShop) {
  let request;
  try { request = bookingRequest(payload, byShop); }
  catch (_) { return json(res, {status:'error', message:'Invalid booking request key'}); }
  const replay = await replayBooking(db(), request);
  if (replay) return json(res, replay);
  const config = await readRotaConfig();
  // Resolve the service once, on the server. This same duration controls the
  // rota check, overlap query and saved row, even if the panel edits the
  // service while this request is in flight. Never trust payload.duration.
  if (!byShop && !bookingIsOpen(config)) {
    return json(res, { status: 'error', message: await refuseBooking(config, payload, byShop) });
  }
  const sql = db();
  const service = trimmed(payload.service);
  const known = await sql`
    SELECT name_en, price, duration_min FROM services
     WHERE name_en = ${service} OR name_nl = ${service}
     ORDER BY position LIMIT 1`;
  if (!known.length) {
    return json(res, { status: 'error', message: 'Please choose one of the services offered' });
  }
  const duration = Number(known[0].duration_min) || rota.SLOT_MINUTES;
  const price = Number(known[0].price);
  const refusal = await refuseBooking(config, payload, byShop, duration);
  if (refusal) return json(res, await replayBooking(sql, request) || { status: 'error', message: refusal });

  const date = trimmed(payload.date);
  const time = trimmed(payload.time);
  const minutes = rota.clockToMinutes(time);
  const clock = rota.minutesToClock(minutes);
  const asked = normaliseBarber(payload.barber);

  // A real chair keeps the exclusion guard effective. Preference is stored
  // separately, so assigning Any does not promise that person to the customer.
  const candidates = asked ? [asked] : [];
  const written = await insertBooking(sql, {
    date, clock, service, price, duration, payload, config, time, asked, candidates, request,
    source: byShop ? 'shop' : 'web'
  });

  // Only the request that inserted the row sends notifications.
  if (written.replay) return json(res, written.replay);
  if (written.error) return json(res, await replayBooking(sql, request) || { status: 'error', message: written.error });

  // After the row is safely written. A booking must never fail because an
  // email did. The row, not the payload — so the notification quotes the price
  // and the barber that were recorded, not what the browser claimed.
  const record = Object.assign({}, payload, {
    service, price, barber: written.barber, flexible: !asked,
    phone: canonicalPhone(payload.phone, payload.phoneCountry || 'NL'),
    // The language as it was written down, not as the browser sent it. The
    // payload's copy is unchecked; this one is the value in the row, which is
    // what every later email will be picked from.
    lang: written.lang,
    // Signed over this row's id alone, so the link in the email can do one
    // thing to one appointment and nothing else at all.
    cancelToken: cancelToken(written.id, await getCancelKey())
  });
  await Promise.allSettled([
    // Not when the shop typed it in. The notification exists to tell the shop
    // something arrived while nobody was watching the panel; sending it to the
    // person who is looking at the panel, about the thing they just did, is
    // noise — and noise is how a notification stops being read.
    byShop ? Promise.resolve(false) : sendBookingNotice(record),
    // The confirmation still goes, if they left an address. A customer who
    // rang up and gave their email wants the same proof as one who used the
    // form, and it is the only copy of the time they will have.
    sendCustomerConfirmation(record, config)
  ]);

  return json(res, { status: 'success', message: 'Booking added', barber: asked ? written.barber : rota.ANY_BARBER, duration });
}

/** 'Any Available', 'Any' and '' all mean the same thing: nobody was asked for. */
function normaliseBarber(value) {
  const name = trimmed(value);
  return (name === rota.ANY_BARBER || name === 'Any') ? '' : name;
}

/**
 * Write the row, working down the shop's order when nobody was asked for.
 *
 * The database is what decides, not a check beforehand: two requests can both
 * read the same chair as free. When the index refuses one, that barber is
 * taken and the next in the order is tried — which is exactly what the shop
 * would do at the counter.
 */
async function insertBooking(sql, ctx) {
  const { date, clock, service, price, duration, payload, config, time, asked } = ctx;
  // A pre-check alone loses a race. Verify the database exclusion constraint
  // exists before any insert, including on deployments with an older schema.
  await ensureBookingProtection();
  const source = ctx.source === 'shop' ? 'shop' : 'web';
  // Two languages, and anything else is English. Whatever the browser sent is
  // going into a column and then into the choice of wording for four emails;
  // it is not going in unchecked.
  const lang = trimmed(payload.lang).toLowerCase() === 'nl' ? 'nl' : 'en';
  const clash = 'Someone else booked that time while you were filling this in. Please choose another.';

  // Use a complete day plan whenever flexible appointments can be displaced.
  const flexibleRows=await flexible.readDay(sql,date);
  if(flexibleRows.some(r=>r.flexible===true)) {
    const customerId=await customerFor({phone:payload.phone,phoneCountry:payload.phoneCountry || 'NL',name:payload.name,email:payload.email});
    for(let attempt=0;attempt<3;attempt++) {
      const replay=await replayBooking(sql,ctx.request);
      if(replay) return {replay};
      const snap=await flexible.snapshot(sql,date);
      const currentService=(snap.config.services || []).find(s=>s.nameEN===service || s.nameNL===service);
      if((source==='web' && !bookingIsOpen(snap.config)) || !currentService ||
          Number(currentService.duration)!==duration || Number(currentService.price)!==price) {
        return {error:'The shop settings changed. Please refresh and choose your appointment again.'};
      }
      const proposal=flexible.propose(snap.config,date,snap.rows,time,duration,asked,shopNow());
      if(proposal.status!=='available') return {error:clash};
      try {
        const rows=await flexible.commit(sql,snap,proposal,barber=>sql`INSERT INTO bookings (booked_on,booked_at,service,barber,customer_name,phone,email,price,source,lang,customer_id,duration_min,phone_e164,request_key,request_hash,flexible)
          VALUES (${date}::date,${clock}::time,${service},${barber},${trimmed(payload.name)},${trimmed(payload.phone)},${trimmed(payload.email)},${price},${source},${lang},${customerId},${duration},${canonicalPhone(payload.phone,payload.phoneCountry || 'NL')},${ctx.request?.key || null}::uuid,${ctx.request?.hash || null},${!asked}) RETURNING id`);
        return {barber:proposal.barber,id:rows[0].id,lang};
      } catch(error) {if(!flexible.retryable(error)) throw error;}
    }
    return {error:clash};
  }
  // With no flexible appointments, keep the existing exclusion-backed path.
  // Refused chairs are remembered so a stale read cannot retry one forever.
  const refused = [];
  let deadlockRetries = 0;

  for (let attempt = 0; attempt <= (config.barberNames || []).length; attempt++) {
    let barber = asked;
    if (!asked) {
      const held = await withNewSchema(() => sql`
        SELECT barber FROM bookings
         WHERE status = 'active'
           AND booked_on + booked_at < ${date}::date + ${clock}::time + ${duration} * interval '1 minute'
           AND booked_on + booked_at + duration_min * interval '1 minute' > ${date}::date + ${clock}::time`);
      barber = rota.nextFreeBarber(config, date, time,
                                   held.map(r => r.barber).concat(refused), duration);
      if (!barber) return { error: clash };
    }

    try {
      // The id comes back, because the confirmation email carries a cancel
      // link and a link that cancels one appointment has to name which.
      // The person, before the appointment. Resolved first so the booking can
      // carry the link, and outside the try below so a failure here is a real
      // error rather than something mistaken for a double-booking.
      //
      // Null when there is no usable number. The booking is still written: a
      // record of an appointment does not depend on us having a row for who
      // came to it.
      const customerId = await customerFor({
        phone: payload.phone, phoneCountry: payload.phoneCountry || 'NL', name: payload.name, email: payload.email
      });

      // Serialize only the final write with schedule saves. A config read
      // before the owner saved leave is not permission to book after it.
      const results = await withNewSchema(() => sql.transaction([
        sql`SELECT pg_advisory_xact_lock(73021, 2047)`,
        sql`
        INSERT INTO bookings (booked_on, booked_at, service, barber, customer_name,
                              phone, email, price, source, lang, customer_id, duration_min, phone_e164, request_key, request_hash, flexible)
        SELECT ${date}::date, ${clock}::time, ${service}, ${barber}, ${trimmed(payload.name)},
                ${trimmed(payload.phone)}, ${trimmed(payload.email)}, ${price},
                ${source}, ${lang}, ${customerId}, ${duration}, ${canonicalPhone(payload.phone, payload.phoneCountry || 'NL')}, ${ctx.request?.key || null}::uuid, ${ctx.request?.hash || null}, ${!asked}
        WHERE (${config.specialHoursRevision || null}::text IS NULL OR md5(COALESCE((SELECT value FROM settings WHERE key='barber_special_hours'),'[]'))=${config.specialHoursRevision || null})
          AND EXISTS (SELECT 1 FROM barbers WHERE name = ${barber})
          AND NOT EXISTS (
            SELECT 1 FROM time_off t JOIN barbers b ON b.id = t.barber_id
             WHERE b.name = ${barber} AND ${date}::date BETWEEN t.starts_on AND t.ends_on)
        ON CONFLICT (request_key) DO NOTHING
        RETURNING id`]));
      const written = results[1];
      if (!written.length) {
        const replay = await replayBooking(sql, ctx.request);
        if (replay) return {replay};
        if (asked) return {error: 'That barber is no longer available on that date. Please choose another.'};
        refused.push(barber);
        continue;
      }
      return { barber, id: (written[0] || {}).id, lang };
    } catch (err) {
      // A concurrent retry can lose either the key or chair constraint race.
      // Read the committed winner before trying another chair.
      const replay = await replayBooking(sql, ctx.request);
      if (replay) return {replay};
      // Concurrent GiST checks can deadlock. PostgreSQL has rolled this
      // statement back; retry it so the winner becomes an ordinary clash.
      if (err.code === '40P01' && deadlockRetries++ < 2) {
        attempt--;
        continue;
      }
      if (!/bookings_one_chair|bookings_no_overlap/.test(String(err.constraint || '') + ' ' + String(err.message || ''))) throw err;
      // A specific preference always stays fixed. Only an explicitly flexible
      // existing booking can move when re-reading a concurrent winner.
      if (asked) {
        // A concurrent Any request may have taken this provisional chair.
        // Re-read once so its explicit preference can be handled atomically.
        if(!ctx.flexRetry) return insertBooking(sql,{...ctx,flexRetry:true});
        return { error: clash };
      }
      refused.push(barber);
    }
  }
  return { error: clash };
}

/**
 * What a cancel link refers to, without touching it.
 *
 * The page shows this and asks. A booking that has already been cancelled, or
 * has already happened, answers plainly rather than pretending — somebody who
 * cancelled twice needs to be told it is done, not shown an error.
 */
async function lookupCancel(payload, res) {
  const id = bookingFromCancelToken(payload.token, await getCancelKey());
  if (!id) return json(res, { status: 'error', message: 'That link is not valid any more.' });

  const sql = db();
  const rows = await withNewSchema(() => sql`
    SELECT to_char(booked_on, 'YYYY-MM-DD') AS booked_on, booked_at,
           service, barber, customer_name, status, flexible
      FROM bookings WHERE id = ${id}`);
  if (!rows.length) return json(res, { status: 'error', message: 'We could not find that booking.' });

  const r = rows[0];
  return json(res, {
    status: 'success',
    // No phone number and no email address. The token proves somebody has the
    // email; it does not prove they are the customer, and a link forwarded to
    // a colleague should not hand over the number it was sent to.
    booking: {
      date: r.booked_on,
      time: rota.minutesToLabel(rota.parseClock(r.booked_at)),
      service: r.service,
      barber: r.flexible ? rota.ANY_BARBER : r.barber,
      name: r.customer_name,
      cancelled: r.status === 'cancelled',
      past: r.booked_on < shopNow().date
    }
  });
}

/** Cancel the one appointment the token names. */
async function cancelByLink(payload, res) {
  const id = bookingFromCancelToken(payload.token, await getCancelKey());
  if (!id) return json(res, { status: 'error', message: 'That link is not valid any more.' });

  const sql = db();
  const rows = await withNewSchema(() => sql`
    UPDATE bookings
       SET status = 'cancelled', cancelled_at = now()
     WHERE id = ${id} AND status = 'active'
    RETURNING to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
              booked_at, service, barber, customer_name, phone, email, lang, flexible`);

  // Already cancelled. Not an error: a second click on the same link, or a
  // customer who also rang up, and both should be told the same calm thing.
  if (!rows.length) {
    return json(res, { status: 'success', message: 'That appointment is already cancelled.' });
  }

  const r = rows[0];
  const cancelled = {
    date: r.booked_on,
    time: rota.minutesToLabel(rota.parseClock(r.booked_at)),
    name: r.customer_name, phone: r.phone, email: r.email,
    service: r.service, barber: r.barber, flexible:r.flexible===true, lang: r.lang
  };
  const config = await readConfig();
  await Promise.allSettled([
    sendCancellationNotice(cancelled),
    sendCustomerCancellation(cancelled, config)
  ]);

  return json(res, { status: 'success', message: 'Booking cancelled' });
}

/**
 * Staff cancel exactly one appointment from the authenticated panel.
 * Customers instead use cancelByLink after receiving the token by email.
 *
 * Marked cancelled rather than deleted: the row is what the shop's takings and
 * its no-show history are counted from, and a cancellation is a fact worth
 * keeping. The slot frees up because every availability query filters on
 * status, not on the row being gone.
 */
async function cancelBooking(payload, res) {
  // Public cancellation is email-token-only. Staff retain their authenticated
  // diary action for phone customers, including bookings without an email.
  if (!isAuthorized(payload)) return json(res, {status:'error', message:'Use the confirmation link sent to your registered email.'}, 401);
  const id = Number(payload.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return json(res, { status: 'error', message: 'Booking not found' });
  }

  const sql = db();
  // One ID, not phone/date/time: families can share those across two barbers.
  const rows = await withNewSchema(() => sql`
    UPDATE bookings
       SET status = 'cancelled', cancelled_at = now()
     WHERE id = ${id} AND status = 'active'
    RETURNING to_char(booked_on, 'YYYY-MM-DD') AS booked_on,
              booked_at, service, barber, customer_name, phone, email, lang, flexible`);

  if (rows.length === 0) {
    return json(res, { status: 'error', message: 'Booking not found' });
  }

  const r = rows[0];
  const cancelled = {
    date: r.booked_on,
    time: rota.minutesToLabel(rota.parseClock(r.booked_at)),
    name: r.customer_name, phone: r.phone, email: r.email,
    service: r.service, barber: r.barber, flexible:r.flexible===true, lang: r.lang
  };
  // The shop, and the customer. They were emailed when the appointment was
  // made, so silence when it comes off reads as "did that work?".
  const config = await readConfig();
  await Promise.allSettled([
    sendCancellationNotice(cancelled),
    sendCustomerCancellation(cancelled, config)
  ]);

  return json(res, { status: 'success', message: 'Booking canceled' });
}

// ---- Images ---------------------------------------------------------------

/**
 * Squeeze an uploaded photo down to something a web page should be serving.
 *
 * The panel already shrinks in the browser before uploading, which keeps the
 * upload itself quick. This runs anyway, for three reasons:
 *
 *   - the browser step is not a guarantee. It is one canvas call in one tab,
 *     and this endpoint is reachable by anything holding the password;
 *   - a phone photo carries EXIF, and EXIF from a phone carries the GPS
 *     coordinates it was taken at. sharp drops all metadata unless asked to
 *     keep it, so a photo taken in the shop stops publishing the shop's
 *     location a second time;
 *   - one pass at a fixed quality does not know how big the result came out.
 *     A flat photo lands at 60KB and a busy one at 900KB from the same
 *     settings, so this steps the quality down until it fits.
 *
 * 1600px on the long edge because the gallery lightbox shows these full
 * screen. The cards themselves are a quarter of that.
 */
const MAX_EDGE = 1600;
const TARGET_BYTES = 300 * 1024;
const QUALITY_STEPS = [82, 74, 66, 58];

async function compressImage(bytes, preserveAlpha = false) {
  let sharp;
  try {
    sharp = require('sharp');
  } catch (err) {
    // A logo must never silently become an opaque JPEG if sharp is missing.
    if (preserveAlpha) throw err;
    // Not installed, or no build for this platform. Storing the original is
    // worse than storing a small one and far better than refusing the upload.
    console.warn('[upload] sharp unavailable, storing as received:', err.message);
    return { bytes, contentType: 'image/jpeg' };
  }

  const base = sharp(bytes, { failOn: 'none' })
    .rotate()                 // honour the EXIF orientation before it is dropped
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    // Converted to sRGB and then *tagged* as sRGB. The tag is the part that
    // matters: an untagged image is not a colour, it is a set of numbers with
    // nothing saying what they mean. Chrome guesses sRGB and is right. Safari
    // on an iPhone sends them to a Display P3 screen as they are — the same
    // values across a wider space — so every colour sits deeper than it
    // should and the shop's photographs come out heavy. Half a kilobyte of
    // profile is what makes the two phones draw the same picture.
    .toColourspace('srgb')
    .withIccProfile('srgb');

  if (preserveAlpha) {
    return {bytes: await base.clone().png({compressionLevel:9}).toBuffer(), contentType:'image/png'};
  }
  let out = null;
  for (const quality of QUALITY_STEPS) {
    out = await base.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
    if (out.length <= TARGET_BYTES) break;
  }
  return { bytes: out, contentType: 'image/jpeg' };
}

async function uploadImage(payload, res) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return json(res, {
      status: 'error',
      message: 'Image uploads are not configured. Add BLOB_READ_WRITE_TOKEN in Vercel.'
    });
  }
  const parts = String(payload.dataUrl || '').split(',');
  if (parts.length !== 2) {
    return json(res, { status: 'error', message: 'Malformed image data' });
  }
  const original = Buffer.from(parts[1], 'base64');
  if (!original.length) {
    return json(res, { status: 'error', message: 'That file is empty' });
  }

  let compressed;
  try {
    compressed = await compressImage(original, payload.preserveAlpha === true);
  } catch (err) {
    // Anything sharp cannot read is not a picture, whatever it is called.
    console.error('[upload] could not read that image:', err);
    return json(res, { status: 'error', message: 'That file is not a readable image' });
  }

  // Photos remain JPEG; logos use PNG so transparent backgrounds survive.
  // The extension must match the bytes, regardless of the original filename.
  const requested = String(payload.filename || `image-${Date.now()}`);
  const name = requested.replace(/\.[^.]*$/, '').replace(/[^\w\-]/g, '_').slice(0, 60) || 'image';

  const { put } = require('@vercel/blob');
  // addRandomSuffix so re-uploading a file called photo.jpg does not silently
  // replace the one already on the site.
  const storedName = compressed.contentType === 'image/png' ? `site/${name}.png` : `site/${name}.jpg`;
  const blob = await put(storedName, compressed.bytes, {
    access: 'public', contentType: compressed.contentType, addRandomSuffix: true
  });

  console.log(`[upload] ${name}: ${(original.length / 1024).toFixed(0)}KB in, ` +
              `${(compressed.bytes.length / 1024).toFixed(0)}KB out`);
  return json(res, { status: 'success', url: blob.url });
}

/**
 * A new set of home-screen icons, from a picture the owner chose.
 *
 * Owner-only, with the rest of the branding: this is what the shop looks like
 * on somebody's phone, which is the same kind of decision as the price list.
 *
 * The six files are written under one fixed path per size and the URLs are
 * saved into settings here rather than handed back for the panel to save.
 * Two round trips would mean a set of icons could exist in storage that
 * nothing pointed at, every time a save was interrupted.
 */
async function uploadAppIcon(payload, res) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return json(res, {
      status: 'error',
      message: 'Image uploads are not configured. Add BLOB_READ_WRITE_TOKEN in Vercel.'
    });
  }
  const parts = String(payload.dataUrl || '').split(',');
  if (parts.length !== 2) {
    return json(res, { status: 'error', message: 'Malformed image data' });
  }
  const source = Buffer.from(parts[1], 'base64');
  if (!source.length) return json(res, { status: 'error', message: 'That file is empty' });

  let made;
  try {
    const { makeIconSet } = require('./_lib/icons');
    made = await makeIconSet(source);
  } catch (err) {
    console.error('[icon] could not read that image:', err);
    return json(res, { status: 'error', message: 'That file is not a readable image' });
  }

  const { put } = require('@vercel/blob');
  const sql = db();
  const urls = {};
  const statements = [];
  for (const { file, bytes, setting } of made) {
    // addRandomSuffix, so a browser holding the old icon in its cache is not
    // shown it for a week. The settings row is what points at the current one.
    const blob = await put(`icons/${file}`, bytes, {
      access: 'public', contentType: 'image/png', addRandomSuffix: true
    });
    urls[setting] = blob.url;
    statements.push(sql`
      INSERT INTO settings (key, value) VALUES (${setting}, ${blob.url})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  }
  // One transaction: a half-written set is an icon that does not match itself
  // across the tab, the home screen and the splash screen.
  await sql.transaction(statements);

  console.log('[icon] new set from', (source.length / 1024).toFixed(0) + 'KB');
  return json(res, { status: 'success', icons: urls });
}

// ---- Saving what the panel changed ----------------------------------------

/**
 * The settings the website reads. A save carrying every one of these is a save
 * built from a config that loaded properly, which is what makes it safe to
 * treat as the complete set.
 */
const SITE_SETTINGS = ['hero_title', 'hero_subtitle', 'about_text',
                       'team_title', 'team_text',
                       'contact_phone', 'contact_address', 'instagram_url',
                       'maps_url', 'maps_embed_url'];

/**
 * Settings the panel does not send and must never lose. The visit counter is
 * written by the site, not by the panel, and a save that dropped it would
 * reset the shop's running total to nothing.
 *
 * The icon URLs are the same shape of thing: written by uploadAppIcon, never
 * present in the Website Text form, and a save that pruned them would take the
 * shop's icon off the home screen of every phone it is on.
 *
 * And cancel_key, which signs the cancel button in every confirmation email.
 * Losing it is the quietest failure of the three: the next booking makes a new
 * key, everything the shop can see keeps working, and only the links already
 * sitting in customers' inboxes stop — which the shop hears about, if at all,
 * as customers ringing up to cancel.
 */
// Saved separately from the text form: an older panel's complete text save
// must not prune the Experience photo just because it has not loaded it.
const KEPT_SETTINGS = ['booking_launch_2027_01_01', 'booking_launch_2026_12_01', 'booking_launch_2026_11_01', 'barber_special_hours', 'visit_count', 'cancel_key', 'booking_open', 'about_image', 'hero_image', 'logo_black', 'logo_white']
  .concat(require('./_lib/icons').ICON_SETTINGS);

/**
 * Replace the site's content with what the panel sent.
 *
 * One transaction. The Apps Script wrote each sheet in turn, so a failure
 * halfway through left the services saved and the hours not — and no way to
 * tell which. Here either all of it lands or none of it does.
 */
async function saveCMS(payload, res) {
  const sql = db();
  const statements = [];
  if (Array.isArray(payload.timeOff)) {
    // Skipping a blank row used to report success while silently discarding
    // the leave. Reject the whole edit before touching the saved schedule.
    const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
    const names = Array.isArray(payload.barbers)
      ? payload.barbers.map(b => trimmed(b.name))
      : (await sql`SELECT name FROM barbers`).map(b => b.name);
    for (const row of payload.timeOff) {
      const from = trimmed(row && row.from), to = trimmed(row && row.to) || from;
      if (!row || !validDate(from) || !validDate(to) || to < from || !names.includes(trimmed(row.barber))) {
        return json(res, {status:'error',message:'Every time-off row needs a known barber and valid start/end dates. Nothing was saved.'});
      }
    }
  }
  if (Array.isArray(payload.timeOff) || Array.isArray(payload.barbers) || payload.hours || payload.barberHours || payload.services || payload.settings) {
    statements.push(sql`SELECT pg_advisory_xact_lock(73021, 2047)`);
  }
  if (Array.isArray(payload.timeOff)) {
    // Check before ANY mutation, under the booking writer's lock. Confirming
    // a preview is not permission to miss a new booking that arrived later.
    const approved = Array.isArray(payload.confirmedTimeOffBookings) ? payload.confirmedTimeOffBookings : [];
    statements.push(sql`SELECT set_config('sussex.unconfirmed_leave', EXISTS (
      SELECT 1 FROM bookings k
       WHERE k.status = 'active' AND k.booked_on >= (now() AT TIME ZONE 'Europe/Amsterdam')::date
         AND NOT (k.id = ANY(${approved}::integer[]))
         AND EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(payload.timeOff)}::jsonb)
           AS t(barber text, "from" text, "to" text)
           WHERE t.barber = k.barber AND k.booked_on BETWEEN t."from"::date AND COALESCE(NULLIF(t."to",''),t."from")::date)
      )::text, true)`);
    statements.push(sql`DO $$ BEGIN
      IF current_setting('sussex.unconfirmed_leave') = 'true' THEN
        RAISE EXCEPTION 'time_off_confirmation_required';
      END IF;
    END $$`);
  }

  if (payload.settings) {
    // Old tabs may still echo the signing key from a config loaded before it
    // was made private. Never let a CMS save create or overwrite that key:
    // even a stale value would invalidate links already sent to customers.
    // KEPT_SETTINGS below also keeps a complete save from deleting it.
    // The launch marker is server-owned too. Resetting a completed marker
    // from a stale/forged text save would reopen a deliberately closed shop.
    // The icon addresses are server-owned as well: uploadAppIcon writes them,
    // and /api/splash fetches icon_512 from the server, so a text save must
    // not be able to point it somewhere else.
    const icons = require('./_lib/icons').ICON_SETTINGS;
    const keys = Object.keys(payload.settings).filter(key => key !== 'cancel_key' && key !== 'barber_special_hours' && key !== 'booking_launch_2026_11_01' && key !== 'booking_launch_2026_12_01' && key !== 'booking_launch_2027_01_01' && !icons.includes(key));
    keys.forEach(key => {
      statements.push(sql`
        INSERT INTO settings (key, value) VALUES (${key}, ${String(payload.settings[key] ?? '')})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    });

    // A key the panel stopped sending used to sit in the table for ever, read
    // by nothing. Cleared out — but only when the save is a complete one.
    //
    // The panel always sends the whole settings object, so a save that is
    // missing the fields the site actually reads is a save built from a config
    // that never loaded. Deleting everything absent from that would wipe the
    // shop's own copy, so it is left alone instead.
    if (SITE_SETTINGS.every(key => keys.includes(key))) {
      statements.push(sql`
        DELETE FROM settings
         WHERE key <> ALL(${keys.concat(KEPT_SETTINGS)})`);
    }
  }

  if (Array.isArray(payload.barbers)) {
    const names = payload.barbers.map(b => trimmed(b.name)).filter(Boolean);
    // Anyone dropped from the panel goes, and their rota and time off go with
    // them through ON DELETE CASCADE. Their past appointments stay: the diary
    // keeps the barber's name, not a reference to this row.
    statements.push(sql`DELETE FROM barbers WHERE name <> ALL(${names})`);
    payload.barbers.forEach((b, i) => {
      const name = trimmed(b.name);
      if (!name) return;
      // A panel that predates this sends no flag at all, and a barber who is
      // not mentioned must not be hidden by the omission — so anything that is
      // not exactly false is a yes.
      const onTeam = b.onTeam !== false;
      statements.push(sql`
        INSERT INTO barbers (name, image_url, position, on_team)
        VALUES (${name}, ${trimmed(b.image)}, ${i}, ${onTeam})
        ON CONFLICT (name) DO UPDATE
          SET image_url = EXCLUDED.image_url,
              position  = EXCLUDED.position,
              on_team   = EXCLUDED.on_team`);
    });
  }

  if (Array.isArray(payload.gallery)) {
    statements.push(sql`DELETE FROM gallery`);
    payload.gallery.forEach((url, i) => {
      if (trimmed(url)) statements.push(sql`
        INSERT INTO gallery (image_url, position) VALUES (${trimmed(url)}, ${i})`);
    });
  }

  if (Array.isArray(payload.services)) {
    statements.push(sql`DELETE FROM services`);
    payload.services.forEach((s, i) => {
      statements.push(sql`
        INSERT INTO services (name_en, name_nl, price, duration_min, position)
        VALUES (${trimmed(s.nameEN)}, ${trimmed(s.nameNL) || trimmed(s.nameEN)},
                ${Number(s.price) || 0}, ${Number(s.duration) || 30}, ${i})`);
    });
  }

  if (Array.isArray(payload.hours)) {
    payload.hours.forEach(h => {
      const idx = WEEKDAY_NAMES.indexOf(trimmed(h.day));
      if (idx === -1) return;
      const open = h.open === true;
      // The times are stored whether the day is open or not. They are never
      // read while it is shut, but blanking them means the owner who closes a
      // Sunday and reopens it a month later is handed two empty boxes.
      statements.push(sql`
        INSERT INTO shop_hours (weekday, is_open, opens_at, closes_at)
        VALUES (${indexToIso(idx)}, ${open},
                ${trimmed(h.from) || null}, ${trimmed(h.to) || null})
        ON CONFLICT (weekday) DO UPDATE
          SET is_open = EXCLUDED.is_open,
              opens_at = EXCLUDED.opens_at,
              closes_at = EXCLUDED.closes_at`);
    });
  }

  if (payload.barberHours && typeof payload.barberHours === 'object') {
    Object.keys(payload.barberHours).forEach(who => {
      (payload.barberHours[who] || []).forEach(row => {
        const idx = WEEKDAY_NAMES.indexOf(trimmed(row.day));
        if (idx === -1) return;
        const working = row.working === true;
        statements.push(sql`
          INSERT INTO barber_hours (barber_id, weekday, working, starts_at, ends_at,
                                    break_start, break_end)
          SELECT id, ${indexToIso(idx)}, ${working},
                 ${trimmed(row.from) || null}, ${trimmed(row.to) || null},
                 ${trimmed(row.breakFrom) || null}, ${trimmed(row.breakTo) || null}
            FROM barbers WHERE name = ${trimmed(who)}
          ON CONFLICT (barber_id, weekday) DO UPDATE
            SET working = EXCLUDED.working, starts_at = EXCLUDED.starts_at,
                ends_at = EXCLUDED.ends_at, break_start = EXCLUDED.break_start,
                break_end = EXCLUDED.break_end`);
      });
    });
  }

  if (Array.isArray(payload.timeOff)) {
    // The public config no longer carries the reason typed against time off.
    // A panel tab loaded from it before this change sends rows with no `note`
    // at all, and writing those back as '' would wipe every reason the owner
    // had written. Absent means "keep what is stored"; '' means "cleared".
    const kept = new Map();
    if (payload.timeOff.some(row => row && row.note === undefined)) {
      (await sql`SELECT b.name, to_char(t.starts_on, 'YYYY-MM-DD') AS starts_on,
                        to_char(t.ends_on, 'YYYY-MM-DD') AS ends_on, t.note
                   FROM time_off t JOIN barbers b ON b.id = t.barber_id`)
        .forEach(r => kept.set(`${r.name}|${r.starts_on}|${r.ends_on}`, r.note || ''));
    }
    statements.push(sql`DELETE FROM time_off`);
    payload.timeOff.forEach(row => {
      const from = trimmed(row.from);
      if (!from) return;
      const to = trimmed(row.to) || from;
      const note = row.note === undefined
        ? (kept.get(`${trimmed(row.barber)}|${from}|${to}`) || '') : trimmed(row.note);
      statements.push(sql`
        INSERT INTO time_off (barber_id, starts_on, ends_on, note)
        SELECT id, ${from}, ${to}, ${note}
          FROM barbers WHERE name = ${trimmed(row.barber)}`);
    });
  }

  // Leave closes new bookings; existing appointments must remain in the
  // diary. Count them in the same transaction so the owner can contact them.
  if (Array.isArray(payload.timeOff)) {
    statements.push(sql`SELECT count(*)::int AS leave_conflicts FROM bookings k
      WHERE k.status = 'active' AND k.booked_on >= (now() AT TIME ZONE 'Europe/Amsterdam')::date
        AND EXISTS (SELECT 1 FROM time_off t JOIN barbers b ON b.id = t.barber_id
          WHERE b.name = k.barber AND k.booked_on BETWEEN t.starts_on AND t.ends_on)`);
  }
  let timeOffConflictCount = 0;
  if (statements.length) {
    try {
      const results = await sql.transaction(statements);
      if (Array.isArray(payload.timeOff)) {
        timeOffConflictCount = Number((results[results.length - 1][0] || {}).leave_conflicts) || 0;
      }
    } catch (err) {
      if (String(err.message || '').includes('time_off_confirmation_required')) {
        const conflicts = await sql`SELECT k.id, k.barber,
          to_char(k.booked_on,'YYYY-MM-DD') AS date, left(k.booked_at::text,5) AS time,
          k.service FROM bookings k
          WHERE k.status='active' AND k.booked_on >= (now() AT TIME ZONE 'Europe/Amsterdam')::date
            AND EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(payload.timeOff)}::jsonb)
              AS t(barber text, "from" text, "to" text)
              WHERE t.barber=k.barber AND k.booked_on BETWEEN t."from"::date AND COALESCE(NULLIF(t."to",''),t."from")::date)
          ORDER BY k.booked_on,k.booked_at,k.id`;
        return json(res,{status:'error',confirmationRequired:true,conflicts,
          message:'These bookings overlap the proposed time off. Nothing has been saved.'});
      }
      // The database's own rules, said back in the panel's language. Without
      // this the owner sees a 500 and has to be told to read a log to find out
      // that a day was switched on with no hours in it.
      const why = explainSaveFailure(err);
      if (!why) throw err;
      return json(res, { status: 'error', message: why });
    }
  }
  return json(res, { status: 'success', message: 'Saved', timeOffConflictCount });
}

/** A CHECK constraint the panel can hit, in words, or '' for anything else. */
function explainSaveFailure(err) {
  const text = String((err && err.message) || '');
  if (text.includes('shop_hours_span')) {
    return 'A day is open with no opening and closing time, or closes before it opens.';
  }
  if (text.includes('barber_hours_span')) {
    return 'A barber is marked as working on a day with no hours, or ending before they start.';
  }
  if (text.includes('barber_hours_break')) {
    return 'A break ends before it begins.';
  }
  if (text.includes('time_off_span')) {
    return 'A period of time off ends before it starts.';
  }
  if (text.includes('services_price_check') || text.includes('price >= 0')) {
    return 'A service has a negative price.';
  }
  if (text.includes('duration_min')) {
    return 'A service has a duration of zero.';
  }
  return '';
}
