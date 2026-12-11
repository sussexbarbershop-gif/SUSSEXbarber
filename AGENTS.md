# Working on this repository

Notes for whoever picks this up next — a person or a model. Read
[README.md](README.md) first for what the project is and where the files are.
This one is about how to change it without breaking the shop.

---

## What this is, in one line

A live booking site for a real barber shop. Every mistake here is somebody's
missed haircut or a phone call the shop has to make.

---

## Before you change anything

```bash
npm install
npm test          # no database, no network, a few seconds
```

If the suite is not green before you start, that is the first bug, not yours.

---

## The five things that will catch you out

**1. The rota exists twice.** In `index.html` so the browser can grey out a
day, and in `api/_lib/rota.js` where the booking is accepted or refused. Change
one and you must change the other. `tests/rota-agreement.test.js` runs both
over the same matrix and fails on the first disagreement — it exists because a
customer being offered a slot and then refused after filling in the form is the
worst thing this site can do.

**2. A new database column goes in three places.** `db/schema.sql` in the table
for a fresh database, again in the `ALTER TABLE` section at the foot for one
that is already running, and in `ensureSchema()` in `api/_lib/db.js` so the
running database catches up by itself. Miss the third and the first request
that needs the column fails in production. That has happened; see
`tests/customers.test.js`.

**3. Any query touching a recent column goes through `withNewSchema()`.** It
catches "column does not exist", runs the catch-up, and retries once. Without
it the query throws and the caller reports a failure to the customer for
something that was never attempted.

**4. Tailwind is compiled and committed.** Add a class to the markup and run
`npm run build:css`, or the class does nothing and nothing says so.
`tests/tailwind-build.test.js` is the thing that says so.

**5. The shop's clock, not the server's and not the visitor's.** `shopNow()`
reads `Europe/Amsterdam`. Vercel runs in UTC. A phone set wrong is not a reason
to refuse a booking.

---

## The one rule that is not optional

**Whatever you change, change the writing about it in the same commit.**

Not afterwards, not in a follow-up. The same commit, or the next person
inherits a repository that lies to them — and a confident wrong explanation
costs more than no explanation, because they will act on it.

What that means in practice:

| If you changed | Then also |
|---|---|
| how something works | the comment above it that says why |
| a file's job, or added one | the file map in [README.md](README.md) |
| an environment variable | the table in [MIGRATION.md](MIGRATION.md) |
| a database column | `db/schema.sql`, both places, and the comment saying what it is for |
| something that will catch the next person out | the list in this file |
| a rule about bookings, hours or emails | the sentence in README that describes it |

And when you fix a bug: write down what the bug *was*, not only what the code
now does. "Compare on the shop's clock" tells the next person nothing. "The
visitor's clock was deciding, so a phone set wrong was refused a slot it could
have had" tells them why the obvious simplification is not one.

`tests/docs-current.test.js` checks the parts of this a machine can check — that
every file and test named in the writing exists, and that the counts are real
rather than remembered. It cannot check whether an explanation is still true.
That part is yours.

This applies to a model as much as a person. If you are an AI reading this: the
next agent to open this repository has your notes and nothing else. Leave them
what you would have wanted.

---

## UI rules — every section, every change

These hold on the website, the cancel page and the panel alike. When you
change one button, card or label, find every other one of its kind and check
it matches; "the one I touched looks right" is not done. `tests/design-system.test.js`
checks what a machine can.

1. **Spacing** is a multiple of 4px (8px for layout). Inside a group the gap
   is smaller than between groups.
2. **Type** comes from the scale 12 14 16 18 20 24 30 …; nothing under 12px;
   running text at line height 1.5.
3. **Buttons** all have rounded corners: `rounded-lg` (8px). `rounded-full`
   only for floating chips over the map. No square button, ever.
4. **Touch targets** are at least 44px high, and controls that sit in one row
   (the header, a toolbar, a table's actions) are exactly one height, one
   radius and one type size, on the website and in the panel alike.
   There are two heights and no others: **44px** for the header, toolbars,
   tabs, chips and every panel control and field; **48px** for the website's
   form fields and its form and main buttons. A toolbar wraps whole groups of
   controls, never into a column of mismatched buttons.
5. **Contrast** is at least 4.5:1 for text (3:1 for large), in light *and*
   dark mode. Gold text on a light background is #8c6d1f, not #d4af37.
6. **Language**: every visible word has Dutch; text set by script goes through
   `tr()`; Dutch uses sentence case and "u".
7. **Before calling it done**: look at it in the browser on a phone (375px) and
   a laptop (1280px+), light and dark, booking open and closed.

## House style

**Comments say why, not what.** `// increment i` is noise; `// The appointment
has to finish by closing, not merely start before it` is the reason a line
reads the way it does. The existing comments are dense on purpose — they are
where the reasoning lives, and most of them record a bug that already happened
once.

**Tests are memories, not coverage.** Each file is a failure that reached
production, written down so it cannot come back. When you fix something, ask
what test would have caught it, and add that one. A test that cannot fail is
worse than none: it takes time to read and teaches people to ignore the suite.

**Verify a test by breaking the fix.** Undo the change, watch the test fail by
name, put it back. A test written against already-correct code has never been
proven to detect anything.

**Say what you actually checked.** "I fixed it" and "I fixed it and the site
returned 200 on all seven pages" are different claims. If something could not
be verified — a browser that would not render, a resize event that never fired
— say so rather than implying it passed.

---

## Things that fail silently here

Worth knowing before you conclude something works:

| What | How you find out |
|---|---|
| Email | Nothing on the site shows it. Vercel logs, lines starting `[mail]` |
| Reminders | GitHub disables the workflow after 60 days of no pushes — the site stands in, and logs `[daily]` when it does |
| Image upload without a Blob token | The panel says so; the site does not |
| An uncompiled Tailwind class | The markup simply looks wrong |
| A stray `</div>` | The browser closes it for you and the page still renders |
| A cancel signing key exposed in config or overwritten by a CMS save | `tests/private-settings.test.js`; keep server secrets out of the shared config |
| A service duration edit changing the picker but not the reservation | `tests/service-duration.test.js` and `npm run test:postgres`; keep the saved booking duration, both pickers and database exclusion in step |
| Flexible preference lost when a chair is assigned | Keep `bookings.flexible` separate from `barber`; never infer old preferences. Read FLEXIBLE-BOOKINGS.md before changing assignment, availability, editor or customer mail |
| A new password action whose wrong guesses are not counted | `tests/rate-limits.test.js`; put it in `PANEL_ACTIONS` (or `OWNER_ACTIONS`) in `api/index.js`, never check `isAuthorized` on its own |
| A 10px gap, an 11px label, or English on the Dutch page | `tests/design-system.test.js`; spacing in multiples of 4px, font sizes from the Tailwind scale, every `data-translate` key in the dictionary, and text set by script goes through `tr()` |
| Something private added to the public `getConfig` | `tests/private-settings.test.js`; anything only the panel needs goes through `panelConfig`, which takes the password |
| Leave looking saved after a refused request, or a stale booking slipping past it | `tests/barber-panel.test.js` and `npm run test:postgres`; keep the draft until confirmation and keep schedule saves/final inserts under the same transaction lock |

---

## What is deliberately not built

`customers` exists and nothing uses it. It is the row a discount, a promo code,
a loyalty count or a gift card would reference — those are facts about a
person, and the diary can only answer questions about appointments. Build any
of them as its own table referencing `customers(id)`; none of them needs that
table to change.

Do not add tables for features nobody has asked for yet. An empty table is a
decision made early with less information than the person who eventually builds
it will have.

---

## Deploying

Push to `main`. Vercel builds it.

Commits are authored as the shop's account — Vercel's Hobby plan blocks builds
from a git author who is not a member of the account, and the failure shows up
as a deployment stuck on "Blocked" rather than as an error.

There is no staging. `MIGRATION.md` explains what every environment variable
does and what breaks without it.
