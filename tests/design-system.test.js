// The spacing, type and language rules from the UI/UX review (December 2026).
//
// Measured on the live phone layout before it: a third of all paddings,
// margins and gaps (84 of 257) were off the 4px grid — 10px and 14px mostly,
// from Tailwind half steps and hand-written CSS — with nine font sizes, one of
// them 11px on seventeen pieces of text. Nothing looked broken; things simply
// did not line up, and no two blocks agreed. The rules it settled on:
//
//   spacing  every padding, margin and gap a multiple of 4px (Material and
//            Atlassian both build on 8 with 4 for fine steps); 1-2px stay for
//            hairlines
//   type     the Tailwind scale: 12 14 16 18 20 24 30 36 48 60 72, nothing
//            below 12
//   words    every translatable key has Dutch, the page starts in Dutch
//
// These checks are what keeps the next "just 10px here" from undoing it.
const fs = require('fs');
const path = require('path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

let failed = 0;
const ok = (label, actual, want) => {
  const pass = JSON.stringify(actual) === JSON.stringify(want);
  if (!pass) failed++;
  console.log((pass ? 'PASS  ' : 'FAIL  ') + label +
    (pass ? '' : `   got=${JSON.stringify(actual)} want=${JSON.stringify(want)}`));
};

const TYPE_SCALE = [12, 14, 16, 18, 20, 24, 30, 36, 48, 60, 72];
const inlineCss = html => [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n');
function offGrid(css) {
  const bad = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, prop, value] of clean.matchAll(/\b(padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?|gap|row-gap|column-gap|font-size)\s*:\s*([^;}{]+)/g)) {
    for (const [m, num, unit] of value.matchAll(/(\d*\.?\d+)(px|rem)\b/g)) {
      const px = unit === 'rem' ? +num * 16 : +num;
      if (!px) continue;
      if (prop === 'font-size') { if (px < 72 && !TYPE_SCALE.includes(px)) bad.push(`${prop}: ${m}`); }
      else if (px > 2 && px % 4) bad.push(`${prop}: ${m}`);
    }
  }
  return bad;
}

const site = read('index.html');
const cancel = read('cancel.html');
const adminCss = read('admin/admin.css');

console.log('--- spacing on the 4px grid, type on the scale ---');
ok('the website\'s own CSS', offGrid(inlineCss(site)), []);
ok('the cancel page\'s', offGrid(inlineCss(cancel)), []);
ok('the panel\'s stylesheet', offGrid(adminCss), []);
// The two smaller sheets were missed by the first pass and caught by measuring
// the page afterwards: the header button and step labels were still 13px/11px.
ok('the site\'s polish sheet', offGrid(read('assets/site-polish.css')), []);
ok('the panel\'s UI sheet', offGrid(read('admin/panel-ui.css')), []);
const halfSteps = text => [...text.matchAll(/(?:^|[\s"'`])((?:[a-z]+:)*-?(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y)-(?:0|1|2|3)\.5)(?=[\s"'`]|$)/g)].map(m => m[1]);
ok('no Tailwind half steps (2px, 6px, 10px, 14px)', [...halfSteps(site), ...halfSteps(cancel)], []);
ok('no text under 12px', (site + cancel).match(/\btext-\[(?:[0-9]|1[01])(?:\.\d+)?px\]/g) || [], []);

console.log('--- every word in Dutch ---');
const dictSrc = site.slice(site.indexOf('const dict = {'), site.indexOf('function tr(en)'));
const keys = new Set([...dictSrc.matchAll(/'((?:[^'\\]|\\.)*)'\s*:/g)].map(m => m[1].replace(/\\'/g, "'")));
const BRANDS = ['Instagram'];
const untranslated = [...new Set([...site.matchAll(/data-translate="([^"$]+)"/g)].map(m => m[1]))]
  .filter(k => !keys.has(k) && !BRANDS.includes(k));
ok('every data-translate key has Dutch', untranslated, []);
// Found in English on the Dutch page by the review, each one a real visitor's
// screen: the picker placeholders, the slot status, the thank-you line, the
// team's working days, the calendar's weekday names, the footer.
for (const key of ['Choose barber', 'Choose service', 'Available time slots:', 'Thank you,',
                   '. We look forward to seeing you.', 'Barber', 'Directions', 'Our Barbers',
                   'John Doe', 'you@example.com', 'Mon', 'Sun', 'By appointment',
                   '© 2026 Sussex Barber Shop. All rights reserved.']) {
  ok(`"${key}" has Dutch`, keys.has(key), true);
}
// Dutch writes headings in sentence case and the site addresses customers as
// "u"; these were "Onze Diensten", "Boek Nu" and "Kies je kapper".
for (const [wrong, why] of [["'Gallerij'", 'spelling'], ["'Boek Nu'", 'case'], ["'Onze Diensten'", 'case'],
                            ["Kies je kapper", 'tone'], ["'Werktijden'", 'word']]) {
  ok(`no ${wrong} (${why})`, site.includes(wrong), false);
}
// The owner's own texts in both languages. There was one box per text, so
// a headline typed in Dutch stayed Dutch when a visitor chose English.
{
  const cmsText = new Function('window', (site.match(/function cmsText\(settings, key\) \{[\s\S]*?\n        \}/) || [''])[0] + '; return cmsText;');
  const both = { hero_title: 'Precision work.', hero_title_nl: 'Precisiewerk.' };
  ok('Dutch visitors get the Dutch box', cmsText({ currentLang: 'nl' })(both, 'hero_title'), 'Precisiewerk.');
  ok('English visitors get the English box', cmsText({ currentLang: 'en' })(both, 'hero_title'), 'Precision work.');
  ok('an empty box falls back to the other', cmsText({ currentLang: 'en' })({ hero_title_nl: 'Alleen NL' }, 'hero_title'), 'Alleen NL');
  // Through window: applyLanguage() is in another script and a bare name was
  // undefined there, so the first version left the Dutch headline on EN.
  ok('the language switch redraws them', /window\.renderCmsTexts\(window\.sussexSettings\)/.test(site) && /window\.renderCmsTexts = renderCmsTexts;/.test(site), true);
  const panelJs = read('admin/admin.js');
  ok('the panel has a Dutch box for each text', ['hero_title', 'hero_subtitle', 'about_text', 'team_title', 'team_text']
    .every(k => panelJs.includes(`cms_${k}_nl: '${k}_nl'`) && read('admin/index.html').includes(`id="cms_${k}_nl"`)), true);
}
// The panel's Dutch service names reach the page instead of being ignored.
ok('the owner\'s Dutch service names are learned', /learnServiceNames\(services\);\s*renderServiceCards\(services\)/.test(site), true);

console.log('--- contrast ---');
// #d4af37 on white is 2.0:1. The light-mode override must exist and keep the
// dark photographs (hero, lightbox) on the bright gold.
ok('light mode darkens gold text', /prefers-color-scheme: light\)[\s\S]{0,200}\.text-gold[^{]*\{ color: #8c6d1f; \}/.test(site), true);
ok('but not on the hero photograph', /#hero \.text-gold[^{]*\{ color: #d4af37; \}/.test(site), true);

console.log('--- every button has the same rounded corners ---');
// The hero's call button went live square (0px) beside 8px buttons
// everywhere else; the owner spotted it from a screenshot. Every element
// drawn as a button carries a rounded-* class: rounded-lg (8px) as standard,
// rounded-full only for the floating chips over the map.
const square = [];
for (const file of ['index.html', 'cancel.html', 'privacy.html', 'terms.html']) {
  const text = read(file);
  for (const [, cls] of text.matchAll(/<(?:a|button)\b[^>]*class="([^"]*)"/g)) {
    if (/\b(bg-gold|border-gold|bg-red-600|bg-charcoal-900|fill-btn)\b/.test(cls) && !/\brounded(-\w+)?\b/.test(cls)) {
      square.push(`${file}: ${cls.slice(0, 60)}`);
    }
  }
}
ok('no square buttons', square, []);
ok('the time chips share the radius', /const chipBase = [^;]*rounded-lg/.test(site), true);
// Controls in one row are one height. The header's NL, Mijn afspraken and
// Bel ons were 38, 38 and 36px (and 12px beside 14px type on phones); the
// panel's were 33 to 44px round 6, 8 and 10px.
const polish = read('assets/site-polish.css'), panelUi = read('admin/panel-ui.css');
ok('header controls: one height, radius and type size',
   /#navActions > a, #navActions > button \{[^}]*height: 44px;[^}]*border-radius: 8px;[^}]*font-size: 14px;/.test(polish), true);
ok('panel controls: 8px corners', /\.btn, \.filter-tab, \.picker-toggle, \.slot-chip,[\s\S]{0,200}\{ border-radius: 8px; \}/.test(panelUi), true);
ok('panel controls: 44px tall', /\.btn, \.btn-sm, \.filter-tab, \.picker-toggle \{ min-height: 44px; \}/.test(panelUi), true);
ok('the panel table buttons too', /\.booking-row-actions > \.btn \{[^}]*min-height:44px/.test(adminCss), true);
// Two control heights on the website: 44px (header, chips) and 48px (form
// fields, form and main buttons). They were 48, 50, 54 and 58px side by side.
const formRule = (polish.match(/#barberPickerBtn, #servicePickerBtn[\s\S]*?\{([^}]*)\}/) || ['', ''])[1];
ok('website form controls are one 48px height', /height: 48px;/.test(formRule) && /border-radius: 8px;/.test(formRule), true);
for (const id of ['#submitBtn', '#backToStep2Btn', '#goToStep2Btn', '#datePickerBtn', '#hero [data-cta]'])
  ok(id + ' is in that rule', polish.slice(polish.indexOf('#barberPickerBtn, #servicePickerBtn'), polish.indexOf('height: 48px;', polish.indexOf('#barberPickerBtn, #servicePickerBtn'))).includes(id), true);
// The Bookings toolbar: title and Add in the header, the rest in one toolbar.
const panelHtml = read('admin/index.html');
ok('bookings header holds only the title and Add', /<div class="data-card-header">\s*<h3>Bookings<\/h3>\s*<button[^>]*openShopBookingModal\(\)[^>]*>[^<]*<\/button>\s*<\/div>/.test(panelHtml), true);
ok('filters and tools share one toolbar', /<div class="list-toolbar">\s*<div class="filter-tabs" id="bookingFilters">[\s\S]*?<div class="list-toolbar-tools">\s*<select id="bookingsBarberFilter"/.test(panelHtml), true);
ok('the tab tray is the tabs\' height', /\.filter-tabs \{ padding:0;/.test(panelUi) && /\.filter-tab \{ min-height:44px; padding:0 16px; white-space:nowrap; \}/.test(panelUi), true);
ok('panel fields are 44px too', /input:not\(\[type="checkbox"\]\)[^{]*\{\s*min-height: 44px;/.test(panelUi), true);

console.log('--- while booking is closed, one gold call button ---');
// First live version: the header's "Bel ons" carried .cms-contact-phone-link
// for its number, and site-polish.css paints that class as a transparent nav
// link — so it showed as plain text, next to the desktop's own "Bellen" link.
const callButtons = [...site.matchAll(/<a [^>]*data-cta="call"[^>]*>/g)].map(m => m[0]);
ok('there are three (header, hero, phone menu)', callButtons.length, 3);
ok('neither wears the ghost-link class', callButtons.some(b => /cms-contact-phone-link/.test(b)), false);
ok('both are gold', callButtons.every(b => /\bbg-gold\b/.test(b)), true);
ok('they still get the panel\'s number', /querySelectorAll\('\.cms-contact-phone-link, \[data-cta="call"\]'\)/.test(site), true);
ok('and the small "Bellen" link steps aside', /#navActions \.cms-contact-phone-link'\)\.forEach\(el => \{ el\.style\.display = open \? '' : 'none'; \}\)/.test(site), true);

console.log('--- on a phone the header is the logo and the menu ---');
ok('language and book/call hidden from the phone header', /@media \(max-width:639px\) \{\s*#navActions #langToggleBtn, #navActions \[data-cta\] \{ display:none !important; \}/.test(polish), true);
ok('and offered in the menu instead', /id="mobileMenu"[\s\S]*?data-cta="book"[\s\S]*?data-cta="call"[\s\S]*?data-lang-choice="nl"[\s\S]*?data-lang-choice="en"/.test(site), true);
ok('the menu pair shows the current language', /\[data-lang-choice\]'\)\.forEach\(b =>\s*b\.setAttribute\('aria-pressed', String\(b\.dataset\.langChoice === lang\)\)\)/.test(site), true);

console.log('--- the week starts on Monday ---');
ok('opening hours are sorted Monday first', /const order = \['Monday','Tuesday'[\s\S]{0,200}hours\.slice\(\)\.sort/.test(site), true);

console.log('--- the phone sheet goes from date to time ---');
{
  // The same harness shape as booking-pickers.test.js, reduced to this rule.
  const ids = ['bookingPickerSheet','bookingPickerContent','datePickerBtn','timePickerBtn','date','time',
    'datePickerLabel','timePickerLabel','bookingPickerClose','bookingPickerTitle','datePickerHome',
    'timePickerHome','customCalendar','timePickerContent','timeChipsGrid','bookingForm','bookingPickerDate'];
  const nodes = Object.fromEntries(ids.map(id => [id, { id, value: '', events: {}, setAttribute() {},
    addEventListener(k, f) { this.events[k] = f; }, appendChild(n) { n.parent = this; }, focus() {} }]));
  const doc = { body: { children: [nodes.bookingPickerSheet] }, getElementById: id => nodes[id], addEventListener() {} };
  const media = { matches: true, addEventListener() {} };
  let shown = 0; const micro = [];
  const win = { matchMedia: () => media, currentLang: 'nl', bookingSheetMotion: { show() { shown++; }, hide() { shown--; } } };
  // Tasks and microtasks queued separately: the turn to the times must wait
  // for a task, after the calendar's own click handler has set the date.
  const tasks = [];
  new Function('window','document','MutationObserver','setTimeout','queueMicrotask', read('assets/mobile-booking.js'))
    (win, doc, class { observe() {} }, fn => tasks.push(fn), fn => micro.push(fn));
  nodes.datePickerBtn.events.click();
  const day = { disabled: false, closest: s => (s === '[data-booking-dismiss]' ? null : s.includes('#calendarDaysGrid') ? day : day) };
  nodes.bookingPickerSheet.events.click({ target: day });
  ok('nothing turns before the date is written', [micro.length, nodes.timePickerContent.parent], [0, undefined]);
  nodes.date.value = '2027-01-05'; win.syncMobileBooking(); tasks.shift()();
  ok('picking a date keeps the sheet open', shown, 1);
  ok('and shows the times in it', nodes.timePickerContent.parent, nodes.bookingPickerContent);
  ok('with the calendar put back', nodes.customCalendar.parent, nodes.datePickerHome);
  ok('and the sheet titled for times', nodes.bookingPickerTitle.textContent, 'Kies een tijd');
}

console.log('--- the panel\'s bookings list fits ---');
ok('each cell carries its column name for the phone card', /data-label="Date"/.test(read('admin/admin.js')), true);
ok('and when the list is narrower than 940px the rows become cards', /@container \(max-width: 940px\) \{\s*\.bookings-table thead \{ display: none; \}/.test(adminCss), true);

console.log(failed === 0 ? '\nAll design system tests passed.' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
