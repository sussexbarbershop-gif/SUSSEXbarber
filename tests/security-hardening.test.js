// What a security review of the whole repository (December 2026) found, each
// written down so it cannot come back. The two larger findings have their own
// homes: guessing the password or PIN through any panel action is in
// rate-limits.test.js, and the time-off reasons, the icon settings and the
// splash fetch are in private-settings.test.js. These are the smaller ones.
const fs = require('fs');
const path = require('path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'synthetic-panel-password';
process.env.REPORTS_PIN = process.env.REPORTS_PIN || '4821';
process.env.CRON_SECRET = 'synthetic-cron-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';

let failed = 0;
const ok = (label, actual, want) => {
  const pass = JSON.stringify(actual) === JSON.stringify(want);
  if (!pass) failed++;
  console.log((pass ? 'PASS  ' : 'FAIL  ') + label +
    (pass ? '' : `   got=${JSON.stringify(actual)} want=${JSON.stringify(want)}`));
};
const fnSource = (text, name) =>
  (text.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`)) || [''])[0];

async function main() {
  const auth = require('../api/_lib/auth');
  const daily = require('../api/daily');
  const api = require('../api/index');
  const panel = read('admin/admin.js');
  const site = read('index.html');

  console.log('--- a made-up unlock pass is just wrong, not a crash ---');
  // Sixty-four characters that are not hex decode to fewer bytes, and
  // timingSafeEqual throws on unequal lengths: the request answered 500.
  let threw = false, answer;
  try { answer = auth.unlockPassIsValid(`${Date.now() + 60000}.${'z'.repeat(64)}`); }
  catch (err) { threw = true; }
  ok('no exception', threw, false);
  ok('and not valid', answer, false);
  ok('a real pass still is', auth.unlockPassIsValid(auth.issueUnlockPass().pass), true);

  console.log('--- the cron secret is compared in constant time ---');
  const cron = value => daily.isTheCron({ headers: { authorization: value } });
  ok('the right header', cron('Bearer synthetic-cron-secret'), true);
  ok('a wrong one', cron('Bearer synthetic-cron-secreT'), false);
  ok('a short one', cron('Bearer'), false);
  ok('none at all', cron(undefined), false);
  ok('not a plain === any more', /header === `Bearer/.test(read('api/daily.js')), false);

  console.log('--- a date that does not exist is refused, not crashed on ---');
  // 2026-02-31 matched the pattern and reached `::date`, where PostgreSQL
  // threw and the customer was told something went wrong on our side.
  const config = { settings: { booking_open: 'yes' }, barberNames: [], barberPriority: [] };
  ok('the booking says the date is not valid',
     await api.refuseBooking(config, { date: '2026-02-31', time: '10:00', name: 'A', phone: '0612345678' }, true),
     'That date is not valid');
  ok('and the availability check uses the same test',
     /if \(!isRealDate\(dateParam\)\) return json\(res, \[\]\);/.test(read('api/index.js')), true);

  console.log('--- the panel writes server answers as text ---');
  const toast = fnSource(panel, 'showToast');
  ok('the toast message is not HTML', /\$\{message\}/.test(toast), false);
  ok('it is set as text', /textContent = String\(message/.test(toast), true);
  // escapeHtml() leaves quotes alone, so inside an attribute it is not enough.
  ok('no escapeHtml() inside an attribute',
     (panel.match(/="[^"]*\$\{escapeHtml\(/g) || []), []);

  console.log('--- a spreadsheet export cannot carry a formula ---');
  // Customer names come from the public form. Quoting a CSV field does not
  // stop Excel running =HYPERLINK(...) when the owner opens the export.
  const csvSafe = new Function(fnSource(panel, 'csvSafe') + '; return csvSafe;')();
  ok('a formula becomes text', csvSafe('=HYPERLINK("https://example.com","x")').startsWith("'="), true);
  ok('so does @', csvSafe('@SUM(A1)'), "'@SUM(A1)");
  ok('and a + that is not a number', csvSafe('+cmd'), "'+cmd");
  ok('a phone number is left alone', csvSafe('+31 6 1234 5678'), '+31 6 1234 5678');
  ok('so is a negative number', csvSafe('-5'), '-5');
  ok('and an ordinary name', csvSafe('Ayşe'), 'Ayşe');
  ok('downloadCSV runs every cell through it', /csvSafe\(cell\)/.test(fnSource(panel, 'downloadCSV')), true);

  console.log('--- the signed-in panel reads its own config ---');
  ok('panelConfig, with the password', /action: 'panelConfig', password: adminPassword/.test(panel), true);

  console.log('--- the website does not put names inside JavaScript strings ---');
  // onclick="chooseBarber('O'Brien')" ends the string early: a barber called
  // O'Brien could not be chosen, and a name could carry script.
  ok('no name inside an onclick string', /onclick="choose(Barber|Service)\('\$\{/.test(site), false);
  ok('the button reads its own data attribute',
     /onclick="chooseBarber\(this\.dataset\.barber\)"/.test(site) &&
     /onclick="chooseService\(this\.dataset\.service\)"/.test(site), true);
  ok('the services list escapes the names',
     /data-translate="\$\{escapeAttribute\(s\.nameEN\)\}">\$\{escapeText\(s\.nameEN\)\}<\/h3>/.test(site), true);

  console.log('--- headers on every page ---');
  // Without them /admin could be framed by any site and its buttons clicked
  // through an invisible overlay.
  const vercel = JSON.parse(read('vercel.json'));
  const all = (vercel.headers || []).find(h => h.source === '/(.*)');
  const header = key => ((all && all.headers) || []).find(h => h.key === key)?.value;
  ok('no framing', header('X-Frame-Options'), 'DENY');
  ok('no framing, the modern way', header('Content-Security-Policy'), "frame-ancestors 'none'");
  ok('no content sniffing', header('X-Content-Type-Options'), 'nosniff');

  console.log('--- the reminder workflow holds no token permissions ---');
  ok('permissions: {}', /^permissions: \{\}$/m.test(read('.github/workflows/nudge.yml')), true);

  console.log(failed === 0 ? '\nAll security hardening tests passed.' : `\n${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
