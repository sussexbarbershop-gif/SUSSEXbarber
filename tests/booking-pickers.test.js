// The barber and service grids became two buttons that open a picker sheet.
// This covers the interactive half renderBarberCards/renderServiceCards don't:
// choosing a row applies it, closes the sheet, and updates the button.
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

// Drive the phone controller without a server: the same nodes must return to
// desktop, and captured selection must finish AFTER the picker writes its value.
{
  const assert=require('assert/strict');
  const ids=['bookingPickerSheet','bookingPickerContent','datePickerBtn','timePickerBtn','date','time','datePickerLabel','timePickerLabel','bookingPickerClose','bookingPickerTitle','datePickerHome','timePickerHome','customCalendar','timePickerContent','bookingForm','timeChipsGrid'];
  const nodes=Object.fromEntries(ids.map(id=>[id,{id,value:'',inert:false,events:{},setAttribute(k,v){this[k]=v;},addEventListener(k,f,capture){this.events[k]=f;this[k+'Capture']=capture;},appendChild(n){n.parent=this;},focus(){doc.activeElement=this;}}]));
  const bg={inert:false},alreadyInert={inert:true};
  const doc={body:{children:[bg,alreadyInert,nodes.bookingPickerSheet]},getElementById:id=>nodes[id],events:{},addEventListener(k,f){this.events[k]=f;}};
  const media={matches:true,addEventListener(k,f){this.change=f;}};
  let held=0;const microtasks=[];
  const win={matchMedia:()=>media,currentLang:'en',bookingSheetMotion:{show(){held++;},hide(){held--;}}};
  const source=fs.readFileSync(path.join(__dirname,'../assets/mobile-booking.js'),'utf8');
  new Function('window','document','MutationObserver','setTimeout','queueMicrotask',source)(win,doc,class{constructor(fn){this.fn=fn;}observe(){}},fn=>fn(),fn=>microtasks.push(fn));
  assert.equal(nodes.timePickerBtn.disabled,true);
  nodes.datePickerBtn.events.click();assert.equal(nodes.customCalendar.parent,nodes.bookingPickerContent);
  assert.equal(bg.inert,true);assert.equal(held,1);
  assert.equal(nodes.bookingPickerSheet.clickCapture,true,'selection observed before renderer removes button');
  const picked={disabled:false};
  nodes.bookingPickerSheet.events.click({target:{closest:s=>s==='[data-booking-dismiss]'?null:picked}});
  assert.equal(held,1,'selection close waits for original handler');
  nodes.date.value='2026-09-30';microtasks.shift()();
  assert.equal(held,0);assert.equal(nodes.customCalendar.parent,nodes.datePickerHome);
  assert.match(nodes.datePickerLabel.textContent,/30/);assert.equal(nodes.timePickerBtn.disabled,false);
  assert.equal(bg.inert,false);assert.equal(alreadyInert.inert,true);
  nodes.timePickerBtn.events.click();assert.equal(nodes.timePickerContent.parent,nodes.bookingPickerContent);
  doc.events.keydown({key:'Escape',preventDefault(){}});
  assert.equal(nodes.timePickerContent.parent,nodes.timePickerHome);assert.equal(doc.activeElement,nodes.timePickerBtn);
  nodes.datePickerBtn.events.click();media.matches=false;media.change();
  assert.equal(held,0);assert.equal(nodes.customCalendar.parent,nodes.datePickerHome);
  nodes.datePickerBtn.events.click();assert.equal(held,0,'desktop cannot open phone sheet');
  nodes.time.value='10:30';win.syncMobileBooking();assert.equal(nodes.timePickerLabel.textContent,'10:30');
  nodes.time.value='';win.currentLang='nl';win.syncMobileBooking();assert.equal(nodes.timePickerLabel.textContent,'Kies een tijd');
  console.log('PASS mobile sheet node reuse, selection ordering, focus, inert restoration and desktop resize');
}

// Inline errors must stop the actual submit handler before any prompt/POST,
// keep the draft intact, and retain the shared country-aware phone rules.
{
  const assert = require('assert/strict');
  const phones = require('../assets/phone.js');
  const nodes = {};
  let focused = '';
  for (const id of ['fullName', 'phoneNumber', 'emailAddress', 'phoneNumberCountry']) {
    nodes[id] = { value:'', attrs:{}, listeners:{}, addEventListener(k,f){this.listeners[k]=f;}, hasAttribute(k){return k in this.attrs;}, setAttribute(k,v){this.attrs[k]=v;},
      getAttribute(k){return this.attrs[k];}, removeAttribute(k){delete this.attrs[k];},
      focus(){focused=id;} };
    nodes[id+'Error'] = {hidden:true,textContent:''};
  }
  nodes.phoneNumberCountry.value = 'NL';
  nodes.fullName.value = ' ';
  nodes.phoneNumber.value = '123';
  nodes.emailAddress.value = 'name@';
  const win = {currentLang:'en',SussexPhone:phones};
  const code = ['validateBookingContact','validateBookingContacts','refreshBookingContactErrors','clearBookingContactErrors'].map(grab).join('\n');
  const api = new Function('document','window',code+';return {validateBookingContacts,refreshBookingContactErrors,clearBookingContactErrors};')({getElementById:id=>nodes[id]},win);
  assert.equal(api.validateBookingContacts(true),false);
  assert.equal(focused,'fullName');
  for(const id of ['fullName','phoneNumber','emailAddress']) assert.equal(nodes[id+'Error'].hidden,false);
  assert.equal(nodes.phoneNumber.value,'123');
  win.currentLang='nl';api.refreshBookingContactErrors();
  assert.match(nodes.fullNameError.textContent,/volledige naam/);
  nodes.fullName.value='Preview Customer';nodes.phoneNumber.value='0612345678';nodes.emailAddress.value='';
  assert.equal(api.validateBookingContacts(true),true,'email stays optional');
  nodes.phoneNumberCountry.value='IQ';nodes.phoneNumber.value='07501234567';
  nodes.emailAddress.value='preview@example.com';
  assert.equal(api.validateBookingContacts(true),true,'international numbers use the real parser');
  nodes.phoneNumber.value='123';assert.equal(api.validateBookingContacts(true),false);
  assert.equal(focused,'phoneNumber');
  api.clearBookingContactErrors();assert.equal(nodes.phoneNumberError.hidden,true);
  assert.equal(nodes.phoneNumber.value,'123','clearing errors never clears inputs');
  const wiringStart=html.indexOf("        ['fullName', 'phoneNumber', 'emailAddress'].forEach(id => {\n            // Waiting for Submit");
  const wiring=html.slice(wiringStart,html.indexOf('        // Submit Booking Form Event',wiringStart));
  new Function('document','window',code+'\n'+wiring)({getElementById:id=>nodes[id]},win);
  focused='emailAddress';
  assert.equal(nodes.fullNameError.hidden,true,'untouched field stays quiet');
  nodes.phoneNumber.listeners.blur();
  assert.equal(nodes.phoneNumberError.hidden,false,'leaving invalid phone shows error before submit');
  assert.equal(focused,'emailAddress','blur validation must not steal focus');
  nodes.phoneNumber.value='+31612345678';nodes.phoneNumber.listeners.input();
  assert.equal(nodes.phoneNumberError.hidden,true,'correction clears error while typing');
  nodes.fullName.value=' ';nodes.fullName.listeners.blur();
  assert.equal(nodes.fullNameError.hidden,false);
  nodes.emailAddress.value='bad@';nodes.emailAddress.listeners.blur();
  assert.equal(nodes.emailAddressError.hidden,false);
  nodes.emailAddress.value='';nodes.emailAddress.listeners.input();
  assert.equal(nodes.emailAddressError.hidden,true,'blank optional email stays valid');
  assert.match(html,/<form id="bookingForm" novalidate/);
  for(const id of ['fullName','phoneNumber','emailAddress']) assert.match(html,new RegExp('id="'+id+'"[^>]*aria-describedby="'+id+'Error"'));
  const handler=html.slice(html.indexOf("document.getElementById('bookingForm').addEventListener('submit'"));
  const guard=handler.slice(handler.indexOf('            if (!validateBookingContacts'),handler.indexOf('            const phoneVal'));
  const btn={disabled:true,innerText:'Processing...'};
  const run=new Function('validateBookingContacts','submitBtn','originalText',guard+'return "proceed";');
  assert.equal(run(()=>false,btn,'Confirm'),undefined,'invalid fields cannot reach the POST');
  assert.equal(btn.disabled,false);
  assert.equal(run(()=>true,btn,'Confirm'),'proceed');
  assert.ok(handler.indexOf('validateBookingContacts(true)')<handler.indexOf('await confirmWithoutEmail()'));
  console.log('PASS inline contact errors, first invalid focus, translation, draft preservation and submit guard');
}

function grab(name) {
  const re = new RegExp('^        function ' + name + '\\([\\s\\S]*?^        }', 'm');
  const m = html.match(re);
  if (!m) throw new Error('not found: ' + name);
  return m[0];
}

const ANY_BARBER = 'Any Available';
/** A stand-in element whose classList remembers what is on it, so the tests can
 *  tell placeholder styling from chosen styling. */
const el = (initial = {}, startClasses = []) => {
  const classes = new Set(startClasses);
  const node = {};
  // `hidden` follows the class rather than being set beside it. The sheets are
  // shown and hidden by adding and removing that one class, and a stub where
  // the two could disagree is a stub that can pass while the page is broken.
  const sync = () => { node.hidden = classes.has('hidden'); };
  Object.assign(node, {
    classList: {
      add(c) { classes.add(c); sync(); },
      remove(c) { classes.delete(c); sync(); },
      toggle(c, on) { on ? classes.add(c) : classes.delete(c); sync(); },
      contains(c) { return classes.has(c); }
    },
    // A sheet reaches for its own panel to know when the slide has finished.
    // Nothing here animates, so it answers with a stand-in whose transitionend
    // never fires — which is exactly the case hideSheet's timeout exists for.
    querySelector() { return null; },
    offsetWidth: 0,
    dispatchEvent() {}, addEventListener() {}
  }, initial);
  sync();
  return node;
};

const barberField = el({ value: ANY_BARBER });
const serviceField = el({ value: '' });
const dateField = el({ value: '' });
const barberList = el({ innerHTML: '' });
const serviceList = el({ innerHTML: '' });
const barberLabel = el({ textContent: '' });
const serviceLabel = el({ textContent: '' });
const servicePrice = el({ textContent: '' });
// Both start closed, which is how they are written in the page — a sheet is
// not on screen until somebody asks for it. They used to start open here, and
// the day showSheet() learned to return early on a sheet that was already open
// it stopped opening them at all.
const barberSheet = el({}, ['hidden']);
const serviceSheet = el({}, ['hidden']);

const continueBtn = el({ disabled: true });

const byId = {
  barber: barberField, service: serviceField, date: dateField,
  barberPickerList: barberList, servicePickerList: serviceList,
  barberPickerLabel: barberLabel, servicePickerLabel: serviceLabel,
  servicePickerPrice: servicePrice,
  barberPickerSheet: barberSheet, servicePickerSheet: serviceSheet,
  goToStep2Btn: continueBtn,
  desktopLiveService: null, time: el({ value: '' })
};
global.document = {
  getElementById: id => (id in byId ? byId[id] : null),
  createElement: () => ({
    set textContent(v) { this._t = String(v == null ? '' : v); },
    get innerHTML() { return this._t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  })
};
global.window = {};

// Opening a sheet also holds the page still behind it — see holdPage() in
// index.html, and touch.test.js for what it is for. That lives in a different
// script block and is not one of the functions lifted out below, so it is
// stood in for: this file is about which sheet opens and what it does to the
// form, not about scrolling.
let pageHeld = 0;
global.holdPage = hold => { pageHeld = Math.max(0, pageHeld + (hold ? 1 : -1)); };
let toasts = [];
function showToast(msg) { toasts.push(msg); }
function updateDesktopLiveSummary() {}
function renderCustomCalendar() {}
function renderTimeChips() {}
function noSlotsOn() { return false; }
// English, as the page starts in that language for this harness; the Dutch
// words come from index.html's dictionary through the real tr().
function tr(en) { return en; }
let bookedTimesList = [];

eval([
  'escapeText', 'escapeAttribute', 'setPickerLabelState', 'updateStep1Ready',
  'showSheet', 'hideSheet',
  'renderBarberCards', 'updateBarberPickerLabel', 'chooseBarber',
  'openBarberPicker', 'closeBarberPicker',
  'renderServiceCards', 'updateServicePickerLabel', 'chooseService',
  'openServicePicker', 'closeServicePicker'
].map(grab).join('\n'));

let failed = 0;
const ok = (label, actual, want) => {
  const pass = JSON.stringify(actual) === JSON.stringify(want);
  if (!pass) failed++;
  console.log((pass ? 'PASS  ' : 'FAIL  ') + label +
    (pass ? '' : `   got=${JSON.stringify(actual)} want=${JSON.stringify(want)}`));
};

console.log('--- every inline onclick can actually reach its function ---');
// The site's script runs inside an IIFE, so a function is private unless it is
// published on window. Both picker buttons shipped broken for exactly this
// reason: the markup called openBarberPicker(), the function existed, and the
// browser could not see it. Syntax checks pass either way, so this checks the
// one thing that matters - the name is reachable from an attribute.
{
  const handlers = new Set(
    [...html.matchAll(/on(?:click|change|submit)="(\w+)\(/g)].map(m => m[1])
  );
  const exported = new Set(
    [...html.matchAll(/window\.(\w+)\s*=/g)].map(m => m[1])
  );
  // Handlers declared outside any IIFE are global already; find those too.
  const topLevel = new Set(
    [...html.matchAll(/^    (?:async )?function (\w+)/gm)].map(m => m[1])
  );
  const unreachable = [...handlers].filter(h => !exported.has(h) && !topLevel.has(h)).sort();
  ok('no onclick calls a function trapped inside the IIFE', unreachable, []);
}

console.log('--- all steps keep the booking introduction visible ---');
{
  const wizard = html.match(/function updateWizardUI\(stepNum\)[\s\S]*?\n        \}/);
  const src = wizard ? wizard[0] : '';
  ok('every step uses the same section target as booking links', src.includes("smoothScrollTo('#booking')"), true);
  ok('no obsolete steps anchor remains', html.includes('bookingStepsAnchor'), false);
  ok('book another does not start a competing native scroll', html.includes("document.getElementById('booking').scrollIntoView"), false);
  const indicatorTag = (html.match(/<div id="stepIndicator"[^>]*>/) || [''])[0];
  ok('sticky steps clear the measured nav', indicatorTag.includes('top:calc(var(--nav-h, 5rem) + 8px)'), true);
}

console.log('--- the desktop Live Summary is gone ---');
// It repeated service, barber, date and time under the form on every step,
// reading as four dashes for most of the booking. Step 3 already summarises
// the same four lines where they matter, just before confirming.
// Match the rendered heading, not the comment that explains its removal.
ok('no Live Summary panel', />\s*Live Summary\s*</.test(html), false);
ok('no desktopLive* elements', /desktopLive/.test(html), false);
ok('step 3 still summarises the booking', /id="summaryService"/.test(html), true);

console.log('--- nothing is chosen for the customer ---');
// Both fields used to ship pre-filled ("Classic Haircut", "Any Available"), so
// someone who opened neither picker still booked - for whoever and whatever the
// defaults were - without having chosen either.
ok('the page ships with no barber pre-selected', /id="barber" value=""/.test(html), true);
ok('the page ships with no service pre-selected', /id="service" value=""/.test(html), true);
ok('the Continue button starts disabled', /id="goToStep2Btn" disabled/.test(html), true);

barberField.value = '';
serviceField.value = '';
renderBarberCards([{ name: ANY_BARBER }, { name: 'Hemen' }]);
renderServiceCards([{ nameEN: 'Classic Haircut', duration: 30, price: 28 }]);
ok('barber button reads as a prompt', barberLabel.textContent, 'Choose barber');
ok('service button reads as a prompt', serviceLabel.textContent, 'Choose service');
ok('prompts are styled as placeholders', barberLabel.classList.contains('text-gray-500'), true);
ok('no price is shown before a service is picked', servicePrice.textContent, '');
ok('Continue is blocked with neither chosen', continueBtn.disabled, true);

chooseBarber('Hemen');
ok('Continue is still blocked with only a barber', continueBtn.disabled, true);
chooseService('Classic Haircut');
ok('Continue unlocks once both are chosen', continueBtn.disabled, false);
ok('a real choice is not styled as a placeholder', barberLabel.classList.contains('text-gray-500'), false);

console.log('--- barber picker ---');
barberField.value = 'Hemen';
renderBarberCards([{ name: ANY_BARBER }, { name: 'Hemen' }, { name: 'Amir' }]);
ok('the current barber is checked', /data-barber="Hemen"[^>]*bg-gold\/10/.test(barberList.innerHTML), true);
ok('the others are not', /data-barber="Amir"[^>]*bg-gold\/10/.test(barberList.innerHTML), false);
ok('button label follows the hidden value', barberLabel.textContent, 'Hemen');

barberSheet.hidden = false;
chooseBarber('Amir');
ok('choosing updates the hidden field', barberField.value, 'Amir');
ok('choosing updates the button label', barberLabel.textContent, 'Amir');
// It starts leaving at once; `hidden` goes back on only when it has finished
// travelling, because display:none stops a transition dead.
ok('choosing closes the sheet', barberSheet.classList.contains('sheet-open'), false);
ok('the list redraws to check the new choice', /data-barber="Amir"[^>]*bg-gold\/10/.test(barberList.innerHTML), true);

console.log('--- a barber not working that day resets the date ---');
dateField.value = '2026-09-01';
noSlotsOn = () => true;
chooseBarber('Hemen');
ok('the stale date is cleared', dateField.value, '');
ok('a toast explains why', toasts.some(t => t.includes('Hemen')), true);
dateField.value = '';
noSlotsOn = () => false;

console.log('--- service picker ---');
serviceField.value = 'Classic Haircut';
renderServiceCards([
  { nameEN: 'Classic Haircut', duration: 30, price: 28 },
  { nameEN: 'Skin Fade', duration: 30, price: 28 }
]);
ok('price and duration are shown', /Classic Haircut[\s\S]*~30 min[\s\S]*€28/.test(serviceList.innerHTML), true);
ok('the current service is checked', /data-service="Classic Haircut"[^>]*bg-gold\/10/.test(serviceList.innerHTML), true);
ok('button label follows the hidden value', serviceLabel.textContent, 'Classic Haircut');
ok('button price follows the hidden value', servicePrice.textContent, '€28');

serviceSheet.hidden = false;
chooseService('Skin Fade');
ok('choosing updates the hidden field', serviceField.value, 'Skin Fade');
ok('choosing updates the button label', serviceLabel.textContent, 'Skin Fade');
ok('choosing updates the button price', servicePrice.textContent, '€28');
ok('choosing closes the sheet', serviceSheet.classList.contains('sheet-open'), false);

console.log('--- free text is escaped, not injected ---');
renderBarberCards([{ name: ANY_BARBER }, { name: '<img onerror=x>' }]);
ok('a barber name cannot inject markup', barberList.innerHTML.includes('<img'), false);
renderServiceCards([{ nameEN: '<img onerror=x>', duration: 30, price: 10 }]);
ok('a service name cannot inject markup', serviceList.innerHTML.includes('<img'), false);

console.log('--- and the page stays where it was left ---');
// A sheet covers the screen on a phone. Without this the page scrolled behind
// it while it was open, and closing the sheet left the customer somewhere
// further down the form than they started.
pageHeld = 0;
openBarberPicker();
ok('opening a sheet holds the page', pageHeld, 1);
closeBarberPicker();
ok('and closing it lets go', pageHeld, 0);

// Closing what is already closed must not release a hold it never took: the
// service sheet can be open at the same time, and it would be the one let go.
pageHeld = 0;
openServicePicker();
closeBarberPicker();
ok('closing a shut sheet releases nothing', pageHeld, 1);
closeServicePicker();
ok('and the one that was open still does', pageHeld, 0);

console.log('--- summary edits preserve contact inputs and use existing steps ---');
const contact={fullName:{value:'Test Customer'},phoneNumber:{value:'3123456789'},emailAddress:{value:'test@example.com'},phoneNumberCountry:{value:'IT'}};
let focused='',stepShown=3;const pendingSubmit={disabled:false};
const editDoc={getElementById:id=>id==='submitBtn'?pendingSubmit:contact[id]||{focus(){focused=id;}}};
const edit=new Function('document','updateWizardUI','window','let currentWizardStep=3;'+grab('editBookingSummary')+';return editBookingSummary;')(editDoc,n=>{stepShown=n;},{});
const beforeContact=JSON.stringify(contact);
edit(1);ok('service edit opens picker step',stepShown,1);ok('service edit focuses barber picker',focused,'barberPickerBtn');
edit(2);ok('time edit opens calendar step',stepShown,2);ok('time edit focuses calendar',focused,'customCalendar');
ok('all contact values and country survive edits',JSON.stringify(contact),beforeContact);
pendingSubmit.disabled=true;edit(1);ok('pending submission cannot be interrupted by edit',stepShown,2);
ok('summary service edit is not a submit button',/type="button" id="editSummaryService"/.test(html),true);
ok('summary time edit is not a submit button',/type="button" id="editSummaryTime"/.test(html),true);

// The time-step recap must reflect edits and sum multi-service selections.
{
  const fields={service:{value:'Cut, Beard'},barber:{value:'Any Available'},timeSelectionSummary:{textContent:''}};
  const state={currentLang:'en',sussexServices:[{nameEN:'Cut',nameNL:'Knippen',price:20},{nameEN:'Beard',nameNL:'Baard',price:10}]};
  const recap=new Function('document','window',grab('updateTimeSelectionSummary')+';return updateTimeSelectionSummary;')({getElementById:id=>fields[id]},state);
  recap();ok('time recap sums selected services',fields.timeSelectionSummary.textContent.includes('€30.00'),true);
  state.currentLang='nl';recap();ok('time recap follows language',fields.timeSelectionSummary.textContent.includes('Knippen, Baard'),true);
  fields.service.value='Cut';fields.barber.value='Hemen';recap();ok('time recap follows edits',fields.timeSelectionSummary.textContent.startsWith('Hemen · Knippen'),true);
}

console.log(failed === 0 ? '\nAll picker tests passed.' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
