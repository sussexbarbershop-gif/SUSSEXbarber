// ===========================
// Sussex Barber Shop — Admin Panel JS
// ===========================

// Same origin as the panel, so the password never crosses to another domain.
// This was an Apps Script Web App over nine Google Sheets until the move to
// Postgres; see MIGRATION.md for what changed and why.
const API_URL = "/api";

// ---- Default Data ----
const DEFAULT_SERVICES = [
    { id: 1, nameEN: 'Classic Haircut', nameNL: 'Klassieke knipbeurt', price: 28, duration: 30 },
    { id: 2, nameEN: 'Skin Fade', nameNL: 'Skin Fade', price: 28, duration: 30 },
    { id: 3, nameEN: 'Scissor Cut', nameNL: 'Knippen met schaar', price: 28, duration: 30 },
    { id: 4, nameEN: 'Wash & Haircut', nameNL: 'Haar wassen & knippen', price: 35, duration: 30 },
    { id: 5, nameEN: 'Beard Trim', nameNL: 'Baard trimmen', price: 20, duration: 30 },
    { id: 6, nameEN: 'Clean Shave', nameNL: 'Glad scheren', price: 20, duration: 30 },
    { id: 7, nameEN: 'Classic Haircut + Beard Trim', nameNL: 'Klassieke knipbeurt + baard trimmen', price: 40, duration: 30 },
    { id: 8, nameEN: 'Skin Fade + Beard Trim', nameNL: 'Skin Fade + baard trimmen', price: 40, duration: 30 },
    { id: 9, nameEN: 'One Grade Trim', nameNL: 'Eén lengte trim (tondeuse)', price: 20, duration: 30 },
    { id: 10, nameEN: 'Kids Haircut (Up to 10 Years)', nameNL: 'Kinderknipbeurt (t/m 10 jaar)', price: 21, duration: 30 },
    { id: 11, nameEN: 'Kids Haircut (Up to 13 Years)', nameNL: 'Kinderknipbeurt (t/m 13 jaar)', price: 23, duration: 30 },
];

// Placeholder only, shown for the instant before the server answers. Kept in
// step with the site's bookable slots so the two never contradict each other.
const DEFAULT_HOURS = [
    { day: 'Monday', dayNL: 'Maandag', open: true, from: '12:00', to: '18:00' },
    { day: 'Tuesday', dayNL: 'Dinsdag', open: true, from: '10:00', to: '18:00' },
    { day: 'Wednesday', dayNL: 'Woensdag', open: true, from: '10:00', to: '18:00' },
    { day: 'Thursday', dayNL: 'Donderdag', open: true, from: '10:00', to: '18:00' },
    { day: 'Friday', dayNL: 'Vrijdag', open: true, from: '10:00', to: '18:00' },
    { day: 'Saturday', dayNL: 'Zaterdag', open: true, from: '10:00', to: '18:00' },
    { day: 'Sunday', dayNL: 'Zondag', open: false, from: '10:00', to: '18:00' },
];

const ADMIN_USERNAME = 'admin';

// The booking form's "no preference" option. It sits in the Barbers sheet so
// the site can offer it, but it is not a person: it has no rota and no leave.
// Must match ANY_BARBER in Code.gs and index.html.
const ANY_BARBER = 'Any Available';

// Small stroke icons, in the site's own style, for the handful of spots that
// used to reach for an emoji (✏️ 🗑 ✓ ✕) instead.
const ICON_EDIT = '<svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"></path></svg>';
const ICON_DELETE = '<svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>';
const ICON_CHECK = '<svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>';
const ICON_CROSS = '<svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M6 18L18 6M6 6l12 12"></path></svg>';
const ICON_INFO = '<svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>';

// The password is never stored here. It lives in the deployment's environment
// (Vercel > Settings > Environment Variables > ADMIN_PASSWORD) and is checked
// server-side, so reading this file tells an attacker nothing. It is held in
// memory for the session only, because every write has to be signed with it.
let adminPassword = sessionStorage.getItem('sussex_admin_pw') || '';

/** POST a JSON action and read the reply.
 *
 *  A refusal is returned, not thrown. The server answers a rejected save with
 *  a status and a sentence saying why; throwing on it lost the sentence and
 *  the panel reported "could not reach the server" for a server that had
 *  answered perfectly clearly. Only a request that never got an answer throws.
 */
async function apiPost(payload) {
    const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
    });
    try {
        return await res.json();
    } catch (err) {
        // Not JSON at all — a gateway page, or nothing. There is no message to
        // pass on, so the status is all the panel can say.
        return { status: 'error', message: `The server answered with ${res.status}` };
    }
}

/** Shrink an image in the browser before it ever leaves the machine.
 *  Gallery photos off a phone are several megabytes; at that size the upload
 *  is slow and storage fills up for no visual benefit on a 400px-wide card. */
function shrinkImage(file, maxEdge = 1600, quality = 0.82, preserveAlpha = false) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read that file'));
        reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('That file is not a readable image'));
            img.onload = () => {
                let { width, height } = img;
                if (width > maxEdge || height > maxEdge) {
                    const scale = maxEdge / Math.max(width, height);
                    width = Math.round(width * scale);
                    height = Math.round(height * scale);
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL(preserveAlpha ? 'image/png' : 'image/jpeg', quality));
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

/** Shrink, upload to blob storage, and hand back a URL fit to store. */
async function uploadImage(file, preserveAlpha = false) {
    if (!adminPassword) {
        showToast('Session expired — please sign in again', 'error');
        return null;
    }
    showToast('Uploading image...', 'info');
    try {
        const dataUrl = await shrinkImage(file, preserveAlpha ? 800 : 1600, 0.82, preserveAlpha);
        const result = await apiPost(asOwner({
            action: 'uploadImage',
            password: adminPassword,
            filename: file.name,
            preserveAlpha,
            dataUrl: dataUrl
        }));
        if (result.status !== 'success' || !result.url) {
            showToast(result.message || 'Upload failed', 'error');
            return null;
        }
        return result.url;
    } catch (err) {
        console.error('Upload failed', err);
        showToast('Could not upload that image', 'error');
        return null;
    }
}

/** Push the current content to the server so customers actually see it. */
async function saveToServer(partial, onSaved) {
    if (!adminPassword) {
        showToast('Session expired — please sign in again', 'error');
        return false;
    }
    const finish = typeof beginPanelSave === 'function' ? beginPanelSave() : ()=>{};
    let confirmed = false;
    try {
        let result = await apiPost(asOwner(Object.assign({
            action: 'saveCMS',
            password: adminPassword
        }, partial)));

        while (result.confirmationRequired) {
            const conflicts = result.conflicts || [];
            if (!await confirmTimeOffSave(conflicts)) return false;
            // The server checks these exact bookings again under its lock.
            // A booking arriving during the dialog requires another review.
            result = await apiPost(asOwner(Object.assign({action:'saveCMS',password:adminPassword},
                partial,{confirmedTimeOffBookings:conflicts.map(b => b.id)})));
        }

        if (result.status !== 'success') {
            showToast(result.message || 'Server refused the change', 'error');
            // The ten minutes ran out mid-edit. Put the keypad back rather than
            // leaving an open-looking page whose every save is now refused.
            if (result.locked) lockOwnerPages();
            return false;
        }
        if (onSaved) onSaved(result);
        confirmed = true;
        return true;
    } catch (err) {
        console.error('Sync failed', err);
        showToast('Could not confirm the save. Check your connection and try again.', 'error');
        return false;
    } finally { finish(confirmed); }
}

// ---- State ----
let timeOffConfirmationResolve = null;
function confirmTimeOffSave(conflicts) {
    if (!conflicts.length) return Promise.resolve(true);
    const dialog = document.getElementById('timeOffConfirmation');
    document.getElementById('timeOffConfirmationList').innerHTML = conflicts.map(b =>
        `<li><strong>${escapeHtml(b.date)} · ${escapeHtml(b.time)}</strong> — ${escapeHtml(b.barber)} · ${escapeHtml(b.service)}</li>`).join('');
    return new Promise(resolve => {
        timeOffConfirmationResolve = resolve;
        dialog.oncancel = event => { event.preventDefault(); resolveTimeOffConfirmation(false); };
        dialog.showModal();
        document.getElementById('timeOffCancel').focus();
    });
}

function resolveTimeOffConfirmation(continueSaving) {
    document.getElementById('timeOffConfirmation').close();
    const resolve = timeOffConfirmationResolve;
    timeOffConfirmationResolve = null;
    if (resolve) resolve(continueSaving);
}

// Rebuild from confirmed server data after either config or diary loads.
// A toast/local flag disappears on refresh and can outlive a cancelled leave.
function timeOffConflicts() {
    return bookings.filter(b => b.status !== 'Cancelled' && b.date >= today() &&
        timeOff.some(t => t.barber === b.barberName && b.date >= t.from && b.date <= (t.to || t.from)));
}

// Review used to open the whole diary, leaving the owner to find the clashes.
// Use the same live predicate as the warning, not a snapshot of booking IDs:
// cancelling a booking or removing leave must remove it from this view too.
function reviewTimeOffBookings() {
    const names = [...new Set(timeOffConflicts().map(b => b.barberName))];
    bookingFilter = 'timeOff';
    // An old barber selection must not hide the warning's bookings.
    setBarberFilter(names.length === 1 ? names[0] : '');
    navigateTo('bookings');
}

function renderTimeOffWarning() {
    const box = document.getElementById('barberTimeOffWarning');
    if (!box) return;
    const conflicts = timeOffConflicts();
    box.hidden = conflicts.length === 0;
    box.innerHTML = conflicts.length ? `<strong>Attention: ${conflicts.length} booking(s) overlap time off</strong>
        <p>These bookings are still active. Review them and contact the customers.</p>
        <ul>${conflicts.map(b => `<li>${escapeHtml(b.date)} · ${escapeHtml(b.time)} — ${escapeHtml(b.barberName)} · ${escapeHtml(b.customerName)}</li>`).join('')}</ul>
        <button class="btn btn-primary" onclick="reviewTimeOffBookings()">Review Bookings</button>` : '';
}

/**
 * Today, in the shop.
 *
 * Not the device's today. The panel worked it out with toISOString(), which is
 * UTC — so at half past midnight in Wassenaar it still said yesterday, and the
 * owner reading the diary from another country got a different answer again.
 * The Today filter was on the wrong day and tomorrow's appointments were
 * marked Past. The server sends the shop's date with the config; until that
 * lands, the device's guess is better than nothing.
 */
let shopToday = new Date().toISOString().split('T')[0];
const today = () => shopToday;

/** `days` before or after the shop's today, as 'YYYY-MM-DD'. */
function shopDayOffset(days) {
    const at = new Date(shopToday + 'T00:00:00Z');
    return new Date(at.getTime() + days * 86400000).toISOString().split('T')[0];
}

let currentPage = 'bookings';
let bookings = [];
let services = [];
let hours = [];
let galleryImages = [];
let barbers = [];
let settings = {};
let bookingOpening = null;
let visitCount = 0;
let barberHours = {};   // { 'Hemen': [{ day, working, from, to, breakFrom, breakTo }] }
let timeOff = [];       // [{ barber, from, to, note }]
// False until the server has answered once, so pages can say "loading" instead
// of drawing the placeholders as though they were the shop's real data.
let cmsLoaded = false;

/**
 * Taking a fix to the shop, who have had this panel open since Tuesday.
 *
 * The same problem as the site has, and worse here: a tab that lives on a
 * counter all day is never reloaded, and the people running it are the ones
 * most likely to have reported the bug being fixed. They would go on seeing
 * it, and reasonably conclude nothing had been done.
 *
 * Everything is served with max-age=0, must-revalidate, so a reload is always
 * enough — the difficulty is only ever that nobody reloads. So the panel
 * notices the deploy underneath it changing and fetches itself again.
 *
 * Not while there is unsaved work on screen. The icon editor is the one place
 * that holds something the server has not got, and it already knows whether
 * it does.
 */
let releaseWhenLoaded = '';
let releaseNow = '';

function noteRelease(data) {
    const release = String((data && data.release) || '');
    if (!release) return;                       // not a Vercel deploy: no opinion
    if (!releaseWhenLoaded) releaseWhenLoaded = release;
    releaseNow = release;
}

function reloadIfStale() {
    if (!releaseWhenLoaded || !releaseNow) return;
    if (releaseNow === releaseWhenLoaded) return;
    if (typeof iconDirty !== 'undefined' && iconDirty) return;   // unsaved icon
    if (document.querySelector('.modal-overlay.active')) return; // mid-edit
    console.log('[release] ' + releaseWhenLoaded + ' -> ' + releaseNow + ', reloading');
    window.location.reload();
}

// Coming back to the tab, which for a panel on a counter is the moment
// somebody picks the phone up again.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    fetchLiveCMS().then(reloadIfStale);
});

// ---- Init ----
async function fetchLiveCMS() {
    try {
        // Signed in, the panel reads its own copy: the public getConfig leaves
        // out the reasons typed against time off, and a save built from that
        // copy would have nothing to write back. Before sign-in there is
        // nothing to save, so the public copy is enough to draw the page.
        let data;
        if (adminPassword) {
            data = await apiPost({ action: 'panelConfig', password: adminPassword });
        } else {
            const res = await fetch(API_URL + "?action=getConfig", { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            data = await res.json();
        }
        if (data.status !== 'success') throw new Error(data.message || 'bad response');
        noteRelease(data);
        // A background refresh must not replace the person being edited or
        // overwrite a draft while its save is still in flight.
        if (typeof editingBarberIndex !== 'undefined' && editingBarberIndex >= 0) return;

        if (data.settings) {
            settings = data.settings;
            bookingOpening = data.bookingOpening || null;
            // The visit counter is a row in the settings table.
            visitCount = parseInt(settings.visit_count || '0', 10) || 0;
        }
        if (data.today) shopToday = data.today;
        if (data.barbers && data.barbers.length > 0) barbers = data.barbers;
        if (data.gallery && data.gallery.length > 0) {
            galleryImages = data.gallery.map((g, i) => ({ id: i + 1, src: g, name: 'Img ' + (i + 1) }));
        }
        // Services and hours are read back from the server too, so the panel
        // shows what customers are actually being served.
        if (data.services && data.services.length > 0) services = data.services;
        if (data.hours && data.hours.length > 0) hours = data.hours;
        if (data.barberHours) barberHours = data.barberHours;
        if (data.timeOff) timeOff = data.timeOff;
        renderBrandLogos();
        renderTimeOffWarning();

        cmsLoaded = true;
        saveData();

        // Redraw whatever is open. This was a list of pages to remember to
        // add to, and Website Text was never on it.
        renderPage(currentPage);
    } catch (e) {
        console.error("Failed to fetch live CMS data", e);
        // Let the page draw rather than sit on "Loading…" forever; the retry
        // below is what actually fixes it.
        cmsLoaded = true;
        renderPage(currentPage);
        showToast('Could not load the shop’s details — retrying', 'error');
        setTimeout(fetchLiveCMS, 5000);
    }
}
document.addEventListener('DOMContentLoaded', () => {
    loadData();
    checkAuth();
    setupNavigation();
    setupSidebar();

    // No form to submit — see the markup for why. The button and the Enter key
    // do what a submit would have.
    const pinButton = document.getElementById('ownerPinSubmit');
    if (pinButton) pinButton.addEventListener('click', submitOwnerPin);

    const pinField = document.getElementById('ownerPin');
    if (pinField) {
        pinField.addEventListener('keydown', e => {
            if (e.key === 'Enter') submitOwnerPin(e);
        });
        // It ships readonly so nothing fills it before anyone has asked for
        // it. Every way a person can reach the box clears that — focus alone
        // is the usual trick and is not enough: it does not fire in a window
        // that has not been given focus yet, and a box that will not take a
        // PIN is worse than a box a password manager fills.
        ['focus', 'pointerdown', 'touchstart', 'click', 'keydown'].forEach(event => {
            pinField.addEventListener(event, () => pinField.removeAttribute('readonly'));
        });
    }

    // The pass runs out on its own. Without this the page it unlocked stays on
    // screen until something else redraws it, and the first save after ten
    // minutes is refused with no warning that the lock had come back.
    setInterval(() => {
        if (OWNER_PAGES.includes(currentPage) && !isUnlocked()) {
            const gate = document.getElementById('ownerGate');
            if (gate && gate.style.display === 'none') lockOwnerPages();
        }
    }, 20000);

    // Ask for both straight away; the 500ms wait only delayed the first paint.
    fetchLiveCMS();
    fetchLiveBookings();

    // Refresh bookings in the background. This polled every 10 seconds, but a
    // backend that took closer to ten to answer, so the calls piled up and
    // competed with whatever the owner was actually doing. fetchLiveBookings()
    // now refuses to overlap itself, and a hidden tab is not worth polling.
    setInterval(() => {
        if (!document.hidden) fetchLiveBookings();
    }, 30000);

    // Coming back to the tab should show the current diary immediately.
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) fetchLiveBookings();
    });

    // And the customer reminders, which have no reliable scheduler of their
    // own. See keepRemindersRunning() for why the panel carries them.
    startReminderChecks();

    // The icon editor draws itself once, so the box is not an empty white
    // square until somebody chooses a file.
    wireIconStage();
});

// ---- Auth ----
/**
 * Signed in means both halves, not one.
 *
 * The panel remembers two things: a flag that says to draw the panel, and the
 * password that every request to the server is signed with. They are written
 * together, and if they are ever read apart the result is a panel that looks
 * completely normal and cannot do anything — because the diary it is showing
 * came out of the local cache, and the first thing that actually needs the
 * server comes back "Unauthorized".
 *
 * That is a miserable thing to debug from the outside: nothing looks wrong
 * until you press something, and then the message is about authorisation on a
 * screen you are plainly already authorised to be looking at.
 *
 * So both, or neither.
 */
function checkAuth() {
    const flagged = sessionStorage.getItem('sussex_admin_auth') === 'true';
    const password = sessionStorage.getItem('sussex_admin_pw');
    if (flagged && password) return showAdmin();

    if (flagged && !password) {
        // Half a session. Clear the rest of it rather than leave a flag that
        // will do the same thing again on the next reload.
        sessionStorage.removeItem('sussex_admin_auth');
        console.warn('[auth] signed-in flag with no password — signing out');
    }
    showLogin();
}

function showLogin() {
    document.getElementById('loginWrapper').style.display = 'flex';
    document.getElementById('adminLayout').classList.remove('active');
}

/** The page named in the address bar, if it is one we have. */
function pageFromHash() {
    const wanted = String(location.hash || '').replace(/^#\/?/, '').trim();
    if (!wanted) return '';
    const known = document.querySelector(`.nav-item[data-page="${CSS.escape(wanted)}"]`);
    return known ? wanted : '';
}

function showAdmin() {
    document.getElementById('loginWrapper').style.display = 'none';
    document.getElementById('adminLayout').classList.add('active');
    // Whatever page they were on, not the one the panel opens with. Editing a
    // barber's rota on a phone and pulling to refresh threw the page away and
    // put them back at Today, which on a phone is several taps from where they
    // were and gives no clue that anything was kept.
    navigateTo(pageFromHash() || 'bookings');
    // The diary needs the password, so it can only be asked for once we have
    // one. On a fresh sign-in that is now, not at page load.
    fetchLiveBookings();
}

async function handleLogin(e) {
    e.preventDefault();
    // Phone keyboards may capitalize the username. Only this public label is
    // case-insensitive; send the password unchanged for server verification.
    const username = document.getElementById('loginUsername').value.trim().toLowerCase();
    const password = document.getElementById('loginPassword').value;
    const errorEl = document.getElementById('loginError');
    const submitBtn = e.target.querySelector('button[type="submit"]');

    const fail = (message) => {
        errorEl.style.display = 'block';
        errorEl.textContent = message;
        document.getElementById('loginPassword').value = '';
    };

    if (username !== ADMIN_USERNAME) { fail('Invalid username or password'); return; }

    const originalLabel = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) { submitBtn.textContent = 'Signing in...'; submitBtn.disabled = true; }

    try {
        // Verified by the server, not here.
        const result = await apiPost({ action: 'adminLogin', password: password });

        if (result.status === 'success') {
            adminPassword = password;
            sessionStorage.setItem('sussex_admin_auth', 'true');
            sessionStorage.setItem('sussex_admin_pw', password);
            errorEl.style.display = 'none';
            showAdmin();
            showToast('Welcome back, Admin!', 'success');
        } else {
            fail(result.message || 'Invalid username or password');
        }
    } catch (err) {
        console.error('Login failed', err);
        fail('Could not reach the server. Check your connection and try again.');
    } finally {
        if (submitBtn) { submitBtn.textContent = originalLabel; submitBtn.disabled = false; }
    }
}

function handleLogout() {
    adminPassword = '';
    // The takings go with the session. Signing out and handing the phone over
    // must not leave them one tap away.
    lockOwnerPages();
    sessionStorage.removeItem('sussex_admin_auth');
    sessionStorage.removeItem('sussex_admin_pw');
    showLogin();
}

// ---- Data Management ----
function loadData() {
    // Placeholders only. fetchLiveCMS() and fetchLiveBookings() replace all of
    // these with the server's answer a moment after load; nothing about the
    // shop is persisted on this device.
    services = [...DEFAULT_SERVICES];
    hours = [...DEFAULT_HOURS];
    bookings = [];
    galleryImages = getDefaultGallery();
    visitCount = 0;
    // Do NOT increment visit counter here — only the main site should track visits
}

/** Kept as a no-op seam. The panel calls this from several places after
 *  mutating its in-memory state; persistence is the server's job, done by the
 *  saveToServer() calls below. It was missing entirely before, which made
 *  fetchLiveCMS() and all the barber editing throw. */
function saveData() {
    /* nothing is stored locally */
}

async function saveServices(next = services) {
    if (await saveToServer({ services: next })) {
        services = next;
        showToast('Services updated — customers see this now', 'success');
        return true;
    }
    return false;
}

async function saveHours() {
    if (await saveToServer({ hours: hours })) {
        showToast('Working hours updated — customers see this now', 'success');
    }
}

function saveBookings() {
    // Bookings are owned by the database; fetchLiveBookings() refreshes them.
}

async function saveGallery() {
    // The gallery stores plain URLs, not the panel's {id, src, name} shape.
    if (await saveToServer({ gallery: galleryImages.map(g => g.src) })) {
        showToast('Gallery updated — customers see this now', 'success');
    }
}

// Barbers are saved from the dialog on Our Barbers, which writes the rota and
// time off in the same call; a barbers-only save would leave those behind.

function getDefaultGallery() {
    return [
        { id: 1, src: '../assets/IMG_8582.PNG', name: 'Gallery 1' },
        { id: 2, src: '../assets/IMG_8577.JPEG', name: 'Gallery 2' },
        { id: 3, src: '../assets/IMG_8575.JPEG', name: 'Gallery 3' },
        { id: 4, src: '../assets/IMG_8572.JPEG', name: 'Gallery 4' },
        { id: 5, src: '../assets/IMG_8567.JPEG', name: 'Gallery 5' },
        { id: 6, src: '../assets/IMG_8569.JPEG', name: 'Gallery 6' },
    ];
}

// ---- Navigation ----
function setupNavigation() {
    document.querySelectorAll('.nav-item[data-page]').forEach(item => {
        item.addEventListener('click', () => {
            navigateTo(item.dataset.page);
            closeSidebar();
        });
    });

    // The phone's back button, and anything else that moves through history.
    window.addEventListener('popstate', () => {
        const page = pageFromHash();
        if (page && page !== currentPage) navigateTo(page);
    });
}

function navigateTo(page) {
    currentPage = page;

    // In the address bar, so a refresh comes back here and the phone's back
    // button walks the pages rather than leaving the panel. replaceState on
    // the first page of a session so the history does not start with an entry
    // nobody navigated to.
    const target = '#' + page;
    if (location.hash !== target) {
        if (location.hash) history.pushState(null, '', target);
        else history.replaceState(null, '', target);
    }

    // Update nav
    document.querySelectorAll('.nav-item[data-page]').forEach(el => {
        el.classList.toggle('active', el.dataset.page === page);
    });

    // Update page
    document.querySelectorAll('.page-section').forEach(el => {
        el.classList.toggle('active', el.id === `page-${page}`);
    });

    // Update topbar title
    const titles = {
        bookings: 'Bookings',
        week: 'Week',
        services: 'Services & Pricing',
        hours: 'Working Hours',
        gallery: 'Gallery',
        cms: 'Website Text',
        barbers: 'Our Barbers',        reports: 'Reports'
    };
    document.getElementById('pageTitle').textContent = titles[page] || page;

    // The keypad goes up before the page draws, so a locked page is never
    // painted and then covered.
    renderOwnerGate(page);
    renderPage(page);
}

function renderPage(page) {
    switch (page) {
        case 'bookings': renderBookings(); break;
        case 'week': renderWeek(); break;
        case 'services': renderServices(); break;
        case 'hours': renderHours(); break;
        case 'gallery': renderGallery(); break;
        // Missing, so Our Barbers only ever painted when the config happened to
        // arrive while the page was already open. That took seconds before the
        // backend was sped up, which is why it looked like it worked.
        case 'barbers': renderBarbers(); break;
        case 'cms': renderCms(); break;
        case 'reports': renderReports(); break;
    }
}

// ---- Sidebar Mobile ----
function setupSidebar() {
    const overlay = document.getElementById('sidebarOverlay');
    if (overlay) {
        overlay.addEventListener('click', closeSidebar);
    }
}

function toggleSidebar() {
    document.querySelector('.sidebar').classList.toggle('open');
    document.getElementById('sidebarOverlay').classList.toggle('active');
}

function closeSidebar() {
    document.querySelector('.sidebar').classList.remove('open');
    document.getElementById('sidebarOverlay').classList.remove('active');
}

// ---- Bookings ----
let bookingFilter = 'all';

// Which barber's work is being looked at, or '' for everyone's. Remembered on
// this device: a barber picks their name once and the panel opens on their own
// day from then on, which is the whole point of it.
const NO_PREFERENCE = '__any__';
let barberFilter = localStorage.getItem('sussex_admin_barber') || '';

/** The names to offer, in the order the booking form offers them. */
function barberFilterNames() {
    return (barbers || [])
        .map(b => String(b.name || '').trim())
        .filter(name => name && name !== ANY_BARBER);
}

/**
 * Fill both dropdowns and keep them saying the same thing.
 *
 * One choice, two pages: switching to the week after narrowing the list to
 * your own name and finding the whole shop's week there again is the kind of
 * thing that gets a filter ignored.
 */
function renderBarberFilters() {
    const names = barberFilterNames();
    // A name that has since been removed from the panel would otherwise leave
    // the select showing nothing while quietly filtering everything out.
    // Cleared here rather than through setBarberFilter(), which would call
    // back into this and the renders that call it.
    if (barberFilter && barberFilter !== NO_PREFERENCE && !names.includes(barberFilter)) {
        barberFilter = '';
        localStorage.removeItem('sussex_admin_barber');
    }

    const options = [
        `<option value="">All barbers</option>`,
        ...names.map(name =>
            `<option value="${escapeAttr(name)}">${escapeHtml(name)}</option>`),
        `<option value="${NO_PREFERENCE}">No preference</option>`
    ].join('');

    ['bookingsBarberFilter', 'weekBarberFilter'].forEach(id => {
        const select = document.getElementById(id);
        if (!select) return;
        select.innerHTML = options;
        select.value = barberFilter;
        select.onchange = () => setBarberFilter(select.value);
        // Last, because it reads the value and the options it has just been
        // given. Safe to call again: it repaints the one that is already there.
        buildPicker(select);
    });
}

function setBarberFilter(name) {
    barberFilter = name || '';
    if (barberFilter) localStorage.setItem('sussex_admin_barber', barberFilter);
    else localStorage.removeItem('sussex_admin_barber');
    renderBarberFilters();
    renderBookings();
    renderWeeklyPlannerGrid();
    // The count in the sidebar follows the filter too, or a barber looking at
    // their own day is told the whole shop's number beside it.
    updateUpcomingBadge();
}

/** The chosen barber's appointments, or everyone's. */
function forChosenBarber(list) {
    if (!barberFilter) return list;
    if (barberFilter === NO_PREFERENCE) {
        // Nobody was asked for, so nobody's name is on it — these are the ones
        // whoever is free picks up.
        return list.filter(b => b.flexible || !b.barberName || b.barberName === 'Any' ||
                                b.barberName === ANY_BARBER);
    }
    return list.filter(b => b.barberName === barberFilter);
}

/**
 * When a booking arrived, in the words someone actually uses.
 *
 * The list is ordered by this, so it has to be readable at a glance: "20m ago"
 * says new, "2026-08-13 01:00" makes you work it out. The exact moment is on
 * the cell's tooltip for when it matters.
 */
function bookedAgo(iso) {
    if (!iso) return '—';
    const at = new Date(iso);
    if (isNaN(at.getTime())) return '—';

    const seconds = Math.round((Date.now() - at.getTime()) / 1000);
    if (seconds < 0) return 'just now';        // a clock slightly ahead of ours
    if (seconds < 60) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.round(hours / 24);
    if (days === 1) return 'yesterday';
    if (days < 7) return days + ' days ago';
    // Past a week "37 days ago" stops meaning anything; the date is clearer.
    return at.toLocaleDateString(undefined, { day: '2-digit', month: 'short' });
}

/** The whole moment, for the tooltip and the exported file. */
function bookedAtFull(iso) {
    if (!iso) return '';
    const at = new Date(iso);
    if (isNaN(at.getTime())) return '';
    return at.toLocaleString(undefined, {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
    });
}

/** "Hemen · 4 appointments" — never a total anyone could add money to. */
function listCaption(count, noun) {
    const who = !barberFilter ? 'Everyone'
              : barberFilter === NO_PREFERENCE ? 'No preference'
              : barberFilter;
    return `${who} · ${count} ${count === 1 ? noun : noun + 's'}`;
}

/**
 * The appointments the Bookings page is showing: the chosen barber's, narrowed
 * to the chosen period, newest arrival first.
 *
 * Shared with the CSV export, which used to send every booking in the diary
 * however the page was filtered — so a barber who had narrowed the list to
 * their own week exported the whole shop's year.
 */
function visibleBookings() {
    let filtered = forChosenBarber(bookingFilter === 'timeOff' ? timeOffConflicts() : bookings);

    const day = today();
    const weekAgo = shopDayOffset(-7);

    if (bookingFilter === 'today') {
        filtered = filtered.filter(b => b.date === day);
    } else if (bookingFilter === 'week') {
        filtered = filtered.filter(b => b.date >= weekAgo);
    } else if (bookingFilter === 'upcoming') {
        filtered = filtered.filter(b => b.date >= day);
    }

    // Newest arrival first — the booking that came in last is the one nobody
    // has seen yet. Sorting by the appointment date instead put next month's
    // diary above a booking made five minutes ago.
    return [...filtered].sort((a, b) => {
        const arrived = String(b.bookedAt || '').localeCompare(String(a.bookedAt || ''));
        if (arrived !== 0) return arrived;
        // Older rows predate created_at being sent; fall back to the
        // appointment so their order is at least stable.
        return String(b.date + b.time).localeCompare(String(a.date + a.time));
    });
}

function renderBookings() {
    // The dropdown is filled from the config, which can arrive after this page
    // is first drawn — and did, whenever the diary failed to load: the barber
    // list came down with the config and the select stayed empty.
    renderBarberFilters();

    const day = today();
    const filtered = visibleBookings();

    const caption = document.getElementById('bookingsCaption');
    if (caption) caption.textContent = listCaption(filtered.length, 'appointment') +
        (bookingFilter === 'timeOff' ? ' · Time off conflicts' : '');

    // Which tab is lit, before anything can return early. This ran at the foot
    // of the function, after a `return` taken whenever the filter matched
    // nothing — so tapping Today on a quiet day left the highlight on the tab
    // you had come from, and the button looked broken rather than empty.
    document.querySelectorAll('#bookingFilters .filter-tab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.filter === bookingFilter);
    });

    const tbody = document.getElementById('bookingsBody');
    if (!tbody) return;

    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" class="table-empty">Nothing here</td></tr>`;
        return;
    }

    // The fields are customerName/customerPhone/serviceName/barberName — this
    // read b.name, b.phone, b.service and b.barber, so every one of those four
    // columns rendered blank.
    tbody.innerHTML = filtered.map(b => `
        <tr>
            <td class="cell-strong" data-label="Customer">${escapeHtml(b.customerName)}</td>
            <td data-label="Phone">${b.customerPhone
                    ? `<a class="cell-link" href="tel:${encodeURIComponent(b.customerPhone)}">${escapeHtml(b.customerPhone)}</a>`
                    : '—'}</td>
            <td data-label="Service">${escapeHtml(b.serviceName)}</td>
            <td data-label="Barber">${escapeHtml(b.barberName || 'Any')}${b.flexible ? '<small class="booking-flexible">Any Available</small>' : ''}</td>
            <td class="cell-nowrap" data-label="Date">${escapeHtml(b.date)}</td>
            <td data-label="Time">${escapeHtml(b.time)}</td>
            <td class="cell-muted cell-nowrap" data-label="Booked" title="${escapeAttr(bookedAtFull(b.bookedAt))}">${escapeHtml(bookedAgo(b.bookedAt))}${
                // Only the ones we took ourselves are marked. Marking both
                // would put a label on every row in the table, which is the
                // same as marking none.
                b.source === 'shop' ? ' <span class="cell-muted" title="Taken by the shop, not booked on the website">· by phone</span>' : ''}</td>
            <td data-label="Status">${b.date < day
                    ? '<span class="cell-muted">Past</span>'
                    : '<span class="status-badge confirmed">● Booked</span>' +
                      // Whether the morning reminder can reach them. Only the
                      // absence is marked: a note on every row that does have
                      // an address would be a note on most of the table.
                      (b.hasEmail ? '' : '<span class="cell-muted cell-nowrap" title="No email address, so no reminder can be sent"> no reminder</span>')}</td>
            <td data-label="Actions"><div class="booking-row-actions">
                <button class="btn btn-secondary btn-sm" onclick="openBookingEditor('${escapeAttr(b.id)}')" title="Edit this booking">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="cancelBookingById('${escapeAttr(b.id)}')" title="Cancel this booking">Cancel</button>
            </div></td>
        </tr>
    `).join('');
}

// ---- The app icon --------------------------------------------------------
//
// What a phone shows once somebody adds the site to their home screen. It used
// to be cut from the logo by a script on a laptop, which is fine right up until
// the logo changes and the only person who can redo it is whoever wrote the
// script. This is that job, moved into the panel.
//
// The crop happens here rather than on the server, because choosing one is a
// thing you do by eye — and the only way to choose confidently is to watch the
// circle while you drag. What travels is the square that results. The server
// turns it into the six files a phone asks for and never hears about zoom.

const ICON_BG = '#121212';
let iconImage = null;
/**
 * Whether the picture on screen is the picture that was sent.
 *
 * The editor used to leave "Saved." under the buttons and let the owner carry
 * on dragging and zooming underneath it. So a save, then an adjustment, then a
 * look at the phone reads as the editor doing nothing — the phone is showing
 * exactly what was sent, which is no longer what is on the screen, and nothing
 * anywhere says so. Every change sets this, and only a save clears it.
 */
let iconDirty = false;
let iconView = { scale: 1, x: 0, y: 0 };   // x and y are the picture's centre
let iconBaseScale = 1;                     // what "100%" means for this picture

function iconCanvas() { return document.getElementById('iconCanvas'); }

/** Repaint the preview: charcoal, then the picture where it has been put. */
function drawIcon() {
    const canvas = iconCanvas();
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const size = canvas.width;

    ctx.fillStyle = ICON_BG;
    ctx.fillRect(0, 0, size, size);
    if (!iconImage) {
        ctx.fillStyle = 'rgba(255,255,255,.35)';
        ctx.font = '500 22px Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('No picture yet', size / 2, size / 2);
        return;
    }

    const scale = iconBaseScale * iconView.scale;
    const w = iconImage.naturalWidth * scale;
    const h = iconImage.naturalHeight * scale;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(iconImage, iconView.x - w / 2, iconView.y - h / 2, w, h);
}

/** Start again, with the picture centred and whole. */
function fitIcon() {
    if (!iconImage) return;
    const size = iconCanvas().width;
    // Contain, not cover: a picture that arrives square is shown whole, and one
    // that does not is not silently cropped before anybody has decided how.
    iconBaseScale = Math.min(size / iconImage.naturalWidth, size / iconImage.naturalHeight);
    iconView = { scale: 1, x: size / 2, y: size / 2 };
    const zoom = document.getElementById('iconZoom');
    if (zoom) zoom.value = 100;
    drawIcon();
}

function resetIcon() { fitIcon(); markIconChanged(); }

function setIconZoom(percent) {
    iconView.scale = Math.max(0.5, Math.min(3, Number(percent) / 100));
    drawIcon();
    markIconChanged();
}

function setIconStatus(text) {
    const el = document.getElementById('iconStatus');
    if (el) el.textContent = text;
}

/** The picture has moved since it was last sent. Say so, and keep saying it. */
function markIconChanged() {
    iconDirty = true;
    setIconStatus('Not saved yet — press Save icon.');
    const btn = document.getElementById('iconSaveBtn');
    if (btn) btn.classList.add('is-pending');
}

function markIconSaved(text) {
    iconDirty = false;
    setIconStatus(text);
    const btn = document.getElementById('iconSaveBtn');
    if (btn) btn.classList.remove('is-pending');
}

/**
 * The icon that is on people's phones at this moment, beside the one being
 * composed. Two pictures side by side is the only way to answer "did that
 * work?" without adding the site to a home screen and looking.
 */
function showLiveIcon() {
    const img = document.getElementById('iconLive');
    if (!img) return;
    const url = settings.icon_192 || settings.icon_512 || '';
    img.src = url;
    img.parentElement.style.display = url ? '' : 'none';
}

/**
 * The icon that is on people's phones right now, drawn in the editor.
 *
 * Without this the box says "No picture yet" however many times it has been
 * changed, so the only way to see the current icon is to install the site —
 * and the only way to adjust it is to find the original file again and start
 * from nothing. Loading it means Reset goes back to what is live, and a small
 * change is a small change.
 *
 * crossOrigin, because the icons are served from the blob store and drawing a
 * cross-origin picture onto a canvas taints it. A tainted canvas throws on
 * toDataURL — so without this line the editor would look perfectly normal and
 * fail on Save, which is the worst place to find out.
 */
function loadSavedIcon() {
    // Not over a picture the owner has already chosen and is part-way through
    // placing, which is what leaving this page and coming back would do.
    if (iconImage) return;
    const url = settings.icon_512 || settings.icon_apple;
    if (!url) return;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = () => setIconStatus('');
    img.onload = () => {
        if (iconImage) return;                 // a file was chosen while this loaded
        iconImage = img;
        fitIcon();
        // Not "changed": this is the icon that is already live, so there is
        // nothing to save until the owner touches it.
        markIconSaved('This is the icon in use. Drag or zoom to change it.');
    };
    img.src = url;
}

/** A file chosen from the phone. Read here; nothing is sent until Save. */
function loadIconImage(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => setIconStatus('Could not read that file.');
    reader.onload = () => {
        const img = new Image();
        img.onerror = () => setIconStatus('That file is not a picture the browser can open.');
        img.onload = () => {
            iconImage = img;
            fitIcon();
            markIconChanged();
            setIconStatus('Drag to move it, slide to zoom, then Save icon.');
        };
        img.src = reader.result;
    };
    reader.readAsDataURL(file);
    // So choosing the same file twice in a row still fires.
    input.value = '';
}

/**
 * Dragging, and pinching.
 *
 * Pointer events rather than mouse and touch handled separately: one set of
 * handlers covers a finger, a mouse and a stylus, and the two-finger case
 * falls out of keeping a map of which pointers are currently down.
 */
function wireIconStage() {
    const stage = document.querySelector('.icon-stage');
    const canvas = iconCanvas();
    if (!stage || !canvas) return;

    const down = new Map();
    let lastSpread = 0;

    // The canvas is 512 across and drawn at 200, so a finger moving ten screen
    // pixels has to move the picture by rather more than ten.
    //
    // Guarded, because an element inside a display:none page measures zero and
    // this would divide by it — one NaN in the offsets and the picture is gone
    // with nothing on screen to say why. Nothing hidden can be dragged, so the
    // fallback of 1 is never actually used; it is here so that a bug of that
    // shape cannot exist rather than because it currently does.
    const toCanvas = n => {
        const shown = stage.getBoundingClientRect().width;
        return shown ? n * (canvas.width / shown) : n;
    };

    stage.addEventListener('pointerdown', e => {
        stage.setPointerCapture(e.pointerId);
        down.set(e.pointerId, { x: e.clientX, y: e.clientY });
        lastSpread = 0;
    });

    stage.addEventListener('pointermove', e => {
        if (!down.has(e.pointerId) || !iconImage) return;
        const prev = down.get(e.pointerId);
        down.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (down.size === 1) {
            iconView.x += toCanvas(e.clientX - prev.x);
            iconView.y += toCanvas(e.clientY - prev.y);
            drawIcon();
            markIconChanged();
            return;
        }
        // Two fingers: the distance between them is the zoom.
        const two = [...down.values()];
        const spread = Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y);
        if (lastSpread) {
            const zoom = document.getElementById('iconZoom');
            const next = Math.max(50, Math.min(300, Number(zoom.value) * (spread / lastSpread)));
            zoom.value = Math.round(next);
            setIconZoom(next);
        }
        lastSpread = spread;
    });

    const release = e => { down.delete(e.pointerId); lastSpread = 0; };
    stage.addEventListener('pointerup', release);
    stage.addEventListener('pointercancel', release);

    // A wheel, for whoever does this at a desk.
    stage.addEventListener('wheel', e => {
        if (!iconImage) return;
        e.preventDefault();
        const zoom = document.getElementById('iconZoom');
        const next = Math.max(50, Math.min(300, Number(zoom.value) - e.deltaY * 0.15));
        zoom.value = Math.round(next);
        setIconZoom(next);
    }, { passive: false });

    drawIcon();
}

/** Send the square as it looks now. The server makes the six sizes from it. */
async function saveAppIcon() {
    if (!iconImage) return setIconStatus('Choose a picture first.');
    if (!adminPassword) return showToast('Session expired — please sign in again', 'error');

    const btn = document.getElementById('iconSaveBtn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    setIconStatus('');
    try {
        // PNG rather than JPEG. This is usually line art on a flat colour,
        // which is exactly what JPEG smears — and the server re-encoding it
        // afterwards cannot put back what arrived already damaged.
        const dataUrl = iconCanvas().toDataURL('image/png');
        const answer = await apiPost(asOwner({
            action: 'uploadAppIcon', password: adminPassword, dataUrl
        }));
        if (!answer || answer.status !== 'success') {
            const why = (answer && answer.message) || 'Could not save that icon';
            setIconStatus(why);
            return showToast(why, 'error');
        }
        // Straight into the copy the panel is holding, so a Website Text save a
        // moment later does not send a settings object that predates this.
        Object.assign(settings, answer.icons || {});
        showLiveIcon();
        showToast('Icon saved — remove the old shortcut and add it again to see it', 'success');
        markIconSaved('Saved. This is what phones will show.');
    } catch (err) {
        console.error('Could not save the icon', err);
        showToast('Could not reach the server', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Save icon';
    }
}

// ---- Dropdowns the panel draws itself -------------------------------------
//
// A native <select> opens a list drawn by the operating system. color-scheme
// got it to open dark rather than white, and that is where CSS stops: the
// typeface, the padding and the blue highlight belong to Windows and macOS.
// On a panel that is gold on charcoal it reads as a piece of another program.
//
// The <select> stays. It keeps the options, it keeps the value, and it still
// fires `change` — so renderBarberFilters' onchange and the inline
// onchange="loadShopBookingTimes()" in the markup carry on working and nothing
// else in this file had to learn about any of it. Only the part you can see is
// replaced.

const ICON_CHEVRON = '<svg class="picker-arrow" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"></path></svg>';

/** Every open dropdown but one. Two open at once is two lists over each other. */
function closeOtherPickers(keep) {
    document.querySelectorAll('.picker.is-open').forEach(other => {
        if (other !== keep) setPickerOpen(other, false);
    });
}

function setPickerOpen(picker, open) {
    const toggle = picker.querySelector('.picker-toggle');
    const menu = picker.querySelector('.picker-menu');
    picker.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    menu.hidden = !open;
    if (!open) return;
    closeOtherPickers(picker);
    // Open on the current choice rather than at the top, so a shop with twelve
    // services does not start every time from "Classic Haircut".
    const active = menu.querySelector('[aria-selected="true"]') || menu.firstElementChild;
    if (active) {
        menu.querySelectorAll('.is-active').forEach(o => o.classList.remove('is-active'));
        active.classList.add('is-active');
        active.scrollIntoView({ block: 'nearest' });
    }
}

/**
 * Wrap a <select> in one of these, or repaint the one it already has.
 *
 * Safe to call again whenever the options change — which is every time the
 * barber list is rebuilt or the booking dialog opens.
 */
function buildPicker(select) {
    if (!select) return;
    let picker = select.parentElement;
    if (!picker || !picker.classList.contains('picker')) {
        picker = document.createElement('div');
        picker.className = 'picker' +
            (select.classList.contains('barber-filter') ? ' is-compact' : '');
        select.parentNode.insertBefore(picker, select);
        picker.appendChild(select);
        select.classList.add('picker-native');
        // Out of the tab order and out of the accessibility tree: the button
        // below is what a keyboard and a screen reader deal with. Still
        // focusable by the browser, which is what keeps `required` working.
        select.setAttribute('tabindex', '-1');
        select.setAttribute('aria-hidden', 'true');
        picker.insertAdjacentHTML('beforeend',
            `<button type="button" class="picker-toggle" aria-haspopup="listbox" aria-expanded="false">` +
            `<span class="picker-value"></span>${ICON_CHEVRON}</button>` +
            `<ul class="picker-menu" role="listbox" hidden></ul>`);
        wirePicker(picker);
    }
    paintPicker(picker);
}

function paintPicker(picker) {
    const select = picker.querySelector('.picker-native');
    const menu = picker.querySelector('.picker-menu');
    const chosen = select.selectedIndex;

    picker.querySelector('.picker-value').textContent =
        chosen >= 0 ? select.options[chosen].text : '';

    // The <label for="..."> points at the select, which nothing can see now,
    // so the button has to carry the name itself.
    const label = select.id
        ? document.querySelector(`label[for="${select.id}"]`) : null;
    const name = select.getAttribute('aria-label') ||
                 (label ? label.textContent.replace(/\s+/g, ' ').trim() : '');
    if (name) picker.querySelector('.picker-toggle').setAttribute('aria-label', name);

    menu.innerHTML = Array.from(select.options).map((option, i) => `
        <li class="picker-option" role="option" data-index="${i}"
            aria-selected="${i === chosen}">
            <span>${escapeHtml(option.text)}</span>${i === chosen ? ICON_CHECK : ''}
        </li>`).join('');
}

function wirePicker(picker) {
    const select = picker.querySelector('.picker-native');
    const toggle = picker.querySelector('.picker-toggle');
    const menu = picker.querySelector('.picker-menu');

    const isOpen = () => picker.classList.contains('is-open');
    const close = (refocus) => {
        setPickerOpen(picker, false);
        if (refocus) toggle.focus();
    };

    const choose = (option) => {
        select.selectedIndex = Number(option.dataset.index);
        paintPicker(picker);
        // Everything that cares is listening to the select, not to this.
        select.dispatchEvent(new Event('change', { bubbles: true }));
        close(true);
    };

    const move = (step) => {
        const options = Array.from(menu.querySelectorAll('.picker-option'));
        if (!options.length) return;
        const at = options.findIndex(o => o.classList.contains('is-active'));
        const next = options[Math.min(options.length - 1, Math.max(0, at + step))];
        options.forEach(o => o.classList.remove('is-active'));
        next.classList.add('is-active');
        next.scrollIntoView({ block: 'nearest' });
    };

    toggle.addEventListener('click', () => setPickerOpen(picker, !isOpen()));

    menu.addEventListener('click', e => {
        const option = e.target.closest('.picker-option');
        if (option) choose(option);
    });
    // Following the mouse as well, so arrowing down and then reaching for the
    // pointer does not leave two things looking chosen.
    menu.addEventListener('mousemove', e => {
        const option = e.target.closest('.picker-option');
        if (!option || option.classList.contains('is-active')) return;
        menu.querySelectorAll('.is-active').forEach(o => o.classList.remove('is-active'));
        option.classList.add('is-active');
    });

    picker.addEventListener('keydown', e => {
        if (!isOpen()) {
            if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault();
                setPickerOpen(picker, true);
            }
            return;
        }
        // Stopped here, not passed on: Escape closes the innermost open thing.
        // Nothing above listens for it today, but the day the dialog does,
        // one key press must not shut the list and the dialog together.
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            return close(true);
        }
        // Tab moves on rather than being swallowed — but the list must not be
        // left hanging open over whatever is focused next.
        if (e.key === 'Tab') return close(false);
        if (e.key === 'ArrowDown') { e.preventDefault(); return move(1); }
        if (e.key === 'ArrowUp') { e.preventDefault(); return move(-1); }
        if (e.key === 'Home') { e.preventDefault(); return move(-999); }
        if (e.key === 'End') { e.preventDefault(); return move(999); }
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const active = menu.querySelector('.is-active');
            if (active) choose(active);
        }
    });
}

// Clicking anywhere else closes it. On the document rather than per dropdown,
// so opening a second one does not depend on the first having noticed.
document.addEventListener('click', e => {
    if (!e.target.closest('.picker')) closeOtherPickers(null);
});

// ---- A booking taken over the phone ---------------------------------------
//
// The panel had no way to write one down. Half the shop's bookings arrive by
// phone or through the door, and they were going into a paper diary the
// website could not see — so the site offered slots that were already gone,
// and the takings on the Reports page were the online half of the shop.
//
// Nothing here decides anything. It collects the same six answers the booking
// form collects and posts them; every rule — who is on the floor, whether the
// chair is free, what the service costs, who gets a booking that named nobody
// — is applied by the server, by the same code the website goes through. The
// only thing this file knows about availability is what the server told it.

let shopBookingTime = '';
let shopBookingTimesToken = 0;

function openShopBookingModal() {
    const modal = document.getElementById('shopBookingModal');
    if (!modal) return;
    document.getElementById('shopBookingForm').reset();
    shopBookingTime = '';

    // The services the shop actually sells, priced by the server when the row
    // is written. No price is shown: everyone who signs in shares this
    // password, and what the shop charges is on Reports behind the PIN.
    const service = document.getElementById('shopBookService');
    service.innerHTML = services.map(s =>
        `<option value="${escapeAttr(s.nameEN)}">${escapeHtml(s.nameEN)}</option>`).join('');

    // "Any Available" first and chosen, as on the website. It is the common
    // answer — most people ringing up want a haircut, not a particular pair of
    // hands — and it is the one the shop's own order was written for.
    const barber = document.getElementById('shopBookBarber');
    barber.innerHTML = [`<option value="${escapeAttr(ANY_BARBER)}">${escapeHtml(ANY_BARBER)}</option>`]
        .concat(barbers.filter(b => b.name !== ANY_BARBER)
            .map(b => `<option value="${escapeAttr(b.name)}">${escapeHtml(b.name)}</option>`))
        .join('');

    // Match Edit's native selects, including the phone's accessible picker.

    // Today, because the call is nearly always about today or tomorrow. The
    // shop's date, not the device's — a phone half an hour into tomorrow would
    // otherwise open on a day the shop has not reached.
    const date = document.getElementById('shopBookDate');
    date.value = today();
    date.min = today();

    modal.classList.add('active');
    loadShopBookingTimes();
    // Customer name is first in both Add and Edit, so opening stays at the top.
    setTimeout(() => document.getElementById('shopBookName').focus(), 50);
}

function closeShopBookingModal() {
    document.getElementById('shopBookingModal').classList.remove('active');
    // Anything still in flight is for a dialog nobody is looking at.
    shopBookingTimesToken++;
}

function setShopBookingStatus(text) {
    const status = document.getElementById('shopBookTimeStatus');
    if (status) status.textContent = text;
}

/**
 * The times for the chosen date and barber, from the server.
 *
 * `past=1`, so this morning's slots are still offered — the shop is allowed to
 * write down an appointment that has already started, and the website's
 * fifteen-minute notice is for a stranger filling in a form, not for somebody
 * standing at the counter.
 *
 * The token is a guard against the answers arriving out of order: change the
 * date twice quickly and the first request can land last, painting the grid
 * for a day nobody is looking at any more.
 */
async function loadShopBookingTimes() {
    const grid = document.getElementById('shopBookTimes');
    if (!grid) return;
    const date = document.getElementById('shopBookDate').value;
    const barber = document.getElementById('shopBookBarber').value || ANY_BARBER;
    const service = document.getElementById('shopBookService').value;

    shopBookingTime = '';
    grid.innerHTML = '';
    const mine = ++shopBookingTimesToken;
    if (!date) return setShopBookingStatus('Choose a date first.');

    setShopBookingStatus('Loading times…');

    let all = [];
    let unavailable = [];
    try {
        const url = `${API_URL}?date=${encodeURIComponent(date)}` +
                    `&barber=${encodeURIComponent(barber === ANY_BARBER ? '' : barber)}` +
                    `&service=${encodeURIComponent(service)}&slots=1&past=1`;
        const res = await fetch(url, { cache: 'no-store' });
        const data = await res.json();
        all = Array.isArray(data && data.slots) ? data.slots : [];
        unavailable = Array.isArray(data && data.unavailable) ? data.unavailable : [];
    } catch (err) {
        if (mine !== shopBookingTimesToken) return;
        // Left empty rather than guessed at. A grid drawn from a failed
        // request would show every slot free, and the first thing the shop
        // would know about it is the server refusing the booking.
        return setShopBookingStatus('Could not reach the server. Try again.');
    }
    if (mine !== shopBookingTimesToken) return;

    if (all.length === 0) {
        return setShopBookingStatus(barber === ANY_BARBER
            ? 'The shop is closed that day.'
            : `${barber} does not work that day.`);
    }

    grid.innerHTML = all.map(t => {
        const taken = unavailable.indexOf(t) !== -1;
        return `<button type="button" class="slot-chip" ${taken ? 'disabled' : ''}
                        aria-pressed="false"
                        aria-label="${escapeAttr(t)} — ${taken ? 'already booked' : 'available'}"
                        onclick="chooseShopBookingTime(this, '${escapeAttr(t)}')">
                    <span class="slot-chip-time">${escapeHtml(t)}</span>
                    ${taken ? '<span class="slot-chip-note">Booked</span>' : ''}
                </button>`;
    }).join('');

    const free = all.length - all.filter(t => unavailable.indexOf(t) !== -1).length;
    setShopBookingStatus(free === 0
        ? 'Every time that day is taken.'
        : `${free} of ${all.length} times free. Pick one.`);
}

function chooseShopBookingTime(button, label) {
    document.querySelectorAll('#shopBookTimes .slot-chip').forEach(chip => {
        chip.classList.remove('selected');
        chip.setAttribute('aria-pressed', 'false');
    });
    button.classList.add('selected');
    button.setAttribute('aria-pressed', 'true');
    shopBookingTime = label;
    setShopBookingStatus(`${label} chosen.`);
}

async function submitShopBooking(e) {
    e.preventDefault();
    if (!adminPassword) return showToast('Session expired — please sign in again', 'error');
    if (!shopBookingTime) {
        setShopBookingStatus('Choose a time before adding this to the diary.');
        return showToast('Choose a time', 'error');
    }

    const number = document.getElementById('shopBookPhone').value.trim();
    const country = document.getElementById('shopBookPhoneCountry').value;
    if (!window.SussexPhone || !SussexPhone.canonical(number, country)) {
        showToast('Enter a complete phone number and choose its country code', 'error');
        document.getElementById('shopBookPhone').focus();
        return;
    }
    const submit = document.getElementById('shopBookSubmit');
    // Two taps on a slow connection is two bookings, and the second one would
    // be refused by the index — but only after both had been sent.
    submit.disabled = true;
    submit.textContent = 'Adding…';

    try {
        const answer = await apiPost({
            action: 'addBookingByShop',
            password: adminPassword,
            date: document.getElementById('shopBookDate').value,
            time: shopBookingTime,
            barber: document.getElementById('shopBookBarber').value,
            service: document.getElementById('shopBookService').value,
            name: document.getElementById('shopBookName').value.trim(),
            phone: number,
            phoneCountry: country,
            email: document.getElementById('shopBookEmail').value.trim()
        });

        if (!answer || answer.status !== 'success') {
            const why = (answer && answer.message) || 'Could not add that booking';
            setShopBookingStatus(why);
            showToast(why, 'error');
            // The grid is redrawn: the usual reason a booking is refused is
            // that the chair went while the call was going on, and the times
            // on screen are now a picture of a minute ago.
            loadShopBookingTimes();
            return;
        }

        // Who it actually landed with. "Any Available" is a question, and the
        // server's answer to it is the thing the shop needs to say out loud to
        // the customer still on the phone.
        closeShopBookingModal();
        showToast(`Booked with ${answer.barber || 'the shop'}`, 'success');
        await fetchLiveBookings();
    } catch (err) {
        console.error('Could not add the booking', err);
        showToast('Could not reach the server', 'error');
    } finally {
        submit.disabled = false;
        submit.textContent = 'Add to diary';
    }
}

function setBookingFilter(filter) {
    bookingFilter = filter;
    renderBookings();
}

// updateBookingStatus() and deleteBooking() lived here. A booking has no
// pending state — one arrives booked — so the confirm and reject buttons
// never appeared, and both only edited the local array while the server kept
// the row, so a "deleted" booking came back on the next refresh. Cancelling
// goes through cancelBookingById(), which tells the server.

// ---- Services ----
function renderServices() {
    const container = document.getElementById('servicesContainer');
    if (!container) return;

    container.innerHTML = services.map(s => `
        <div class="edit-card">
            <div class="card-info">
                <div class="card-title">${escapeHtml(s.nameEN)}</div>
                <div class="card-sub">${escapeHtml(s.nameNL)} · ${s.duration} min</div>
            </div>
            <div class="card-price">€${s.price}</div>
            <div class="card-actions">
                <button class="btn btn-secondary btn-sm" onclick="editService(${s.id})" aria-label="Edit">${ICON_EDIT}</button>
                <button class="btn btn-danger btn-sm" onclick="deleteService(${s.id})" aria-label="Delete">${ICON_DELETE}</button>
            </div>
        </div>
    `).join('');
}

function openServiceModal(service = null) {
    const modal = document.getElementById('serviceModal');
    const title = document.getElementById('serviceModalTitle');
    const form = document.getElementById('serviceForm');

    if (service) {
        title.textContent = 'Edit Service';
        document.getElementById('svcId').value = service.id;
        document.getElementById('svcNameEN').value = service.nameEN;
        document.getElementById('svcNameNL').value = service.nameNL;
        document.getElementById('svcPrice').value = service.price;
        document.getElementById('svcDuration').value = service.duration;
    } else {
        title.textContent = 'Add New Service';
        form.reset();
        document.getElementById('svcId').value = '';
    }

    modal.classList.add('active');
}

function closeServiceModal() {
    document.getElementById('serviceModal').classList.remove('active');
}

async function handleServiceSubmit(e) {
    e.preventDefault();
    const id = document.getElementById('svcId').value;
    const data = {
        nameEN: document.getElementById('svcNameEN').value.trim(),
        nameNL: document.getElementById('svcNameNL').value.trim(),
        price: parseFloat(document.getElementById('svcPrice').value),
        duration: parseInt(document.getElementById('svcDuration').value),
    };

    // Keep the form and saved list intact until the server confirms. Closing
    // immediately used to make a refused save look successful.
    let next;
    if (id) next = services.map(s=>s.id===parseInt(id) ? {...s,...data} : s);
    else {
        data.id = services.length ? Math.max(...services.map(s=>s.id))+1 : 1;
        next = [...services,data];
    }
    if (await saveServices(next)) {
        closeServiceModal();
        renderServices();
    }
}

function editService(id) {
    const service = services.find(s => s.id === id);
    if (service) openServiceModal(service);
}

function deleteService(id) {
    if (confirm('Are you sure you want to delete this service?')) {
        services = services.filter(s => s.id !== id);
        saveServices();
        renderServices();
    }
}

// ---- Working Hours ----
function renderHours() {
    const container = document.getElementById('hoursContainer');
    if (!container) return;

    container.innerHTML = hours.map((h, i) => `
        <div class="hours-row">
            <span class="day-name">${h.day}</span>
            <div class="time-inputs">
                ${h.open ? `
                    <input type="time" value="${h.from}" onchange="updateHour(${i}, 'from', this.value)">
                    <span style="color:var(--text-muted)">—</span>
                    <input type="time" value="${h.to}" onchange="updateHour(${i}, 'to', this.value)">
                ` : '<span class="day-closed">Closed</span>'}
            </div>
            <label class="toggle-switch">
                <input type="checkbox" ${h.open ? 'checked' : ''} onchange="toggleDay(${i}, this.checked)">
                <span class="toggle-slider"></span>
            </label>
        </div>
    `).join('');
}

function updateHour(index, field, value) {
    hours[index][field] = value;
    // Clearing a box on an open day would save a day that is open with no
    // hours, which the database refuses — and refuses the whole save with it,
    // so the other six days are lost too. Put the last good value back.
    if (hours[index].open && !value) {
        hours[index][field] = field === 'from' ? DEFAULT_OPEN_FROM : DEFAULT_OPEN_TO;
        renderHours();
        showToast('An open day needs an opening and a closing time', 'error');
        return;
    }
    saveHours();
}

// What a day that has never had hours is opened with. The shop's usual day,
// so the common case is one toggle and nothing else.
const DEFAULT_OPEN_FROM = '10:00';
const DEFAULT_OPEN_TO = '18:00';

function toggleDay(index, isOpen) {
    const day = hours[index];
    day.open = isOpen;
    // A day that has been shut since before the panel existed carries no hours
    // at all, and switching it on used to send exactly that. The save was
    // refused, the toggle stayed on screen looking saved, and the reason was a
    // line in a log. Opening a day now always opens it at some hour.
    if (isOpen) {
        if (!day.from) day.from = DEFAULT_OPEN_FROM;
        if (!day.to) day.to = DEFAULT_OPEN_TO;
    }
    saveHours();
    renderHours();
}

// ---- Website Text ----
// The five boxes on the Website Text page and the Settings rows they write.
// The page had the boxes and a "Save changes" button, but nothing ever
// filled them in and saveCMSData() did not exist, so the owner could type into
// them and lose it on the next click.
const CMS_FIELDS = {
    cms_hero_title: 'hero_title',
    cms_hero_subtitle: 'hero_subtitle',
    cms_about_text: 'about_text',
    cms_team_title: 'team_title',
    cms_team_text: 'team_text',
    // The Dutch box beside each English one. The site shows the box for the
    // visitor's language and falls back to the other when one is empty.
    cms_hero_title_nl: 'hero_title_nl',
    cms_hero_subtitle_nl: 'hero_subtitle_nl',
    cms_about_text_nl: 'about_text_nl',
    cms_team_title_nl: 'team_title_nl',
    cms_team_text_nl: 'team_text_nl',
    cms_contact_phone: 'contact_phone',
    cms_contact_address: 'contact_address',
    cms_instagram_url: 'instagram_url',
    cms_maps_url: 'maps_url',
    cms_maps_embed_url: 'maps_embed_url',
    // Not read by the website — the daily job reads it. It lives here because
    // this is the page that saves settings, and a setting the panel does not
    // send is a setting the next complete save deletes.
    cms_review_url: 'review_url'
};

function renderCms() {
    Object.keys(CMS_FIELDS).forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = settings[CMS_FIELDS[id]] || '';
    });
    // A checkbox, so it is not one of the text fields above. Absent reads as
    // off: the setting shipped closed, and a settings table that has never
    // heard of it is one from before the shop opened booking.
    const openBox = document.getElementById('cms_booking_open');
    if (openBox) {
        openBox.checked = String(settings.booking_open || '')
            .trim().toLowerCase() === 'yes';
    }
    loadSavedIcon();
    showLiveIcon();
    const openingStatus = document.getElementById('cms_booking_opening_status');
    if (openingStatus) openingStatus.textContent = bookingOpening?.status === 'pending'
        ? 'Opens once on 1 January 2027 at 00:00 (Netherlands time). After that, this switch controls booking.'
        : bookingOpening?.status === 'completed'
            ? 'Automatic opening completed. This switch now controls booking; closing it will not reopen it automatically.' : '';
}

async function saveCMSData() {
    // Both text-save locations share this action. The icon has an independent
    // upload/save flow; remind the owner if its preview has unsaved changes.
    if (iconDirty) {
        showToast('The icon has its own Save icon button — press that too', 'info');
    }

    const next = Object.assign({}, settings);
    Object.keys(CMS_FIELDS).forEach(id => {
        const el = document.getElementById(id);
        if (el) next[CMS_FIELDS[id]] = el.value;
    });

    // Written as a word rather than a boolean because every other setting is a
    // string, and a mixed table is a table somebody has to remember the shape
    // of. Written explicitly either way, so the value stops being absent the
    // first time this page is saved.
    const openBox = document.getElementById('cms_booking_open');
    if (openBox) next.booking_open = openBox.checked ? 'yes' : 'no';

    // saveCMS rewrites the settings from what it is sent, so the
    // visit counter has to travel with it or it resets to zero.
    if (settings.visit_count !== undefined) next.visit_count = settings.visit_count;

    // A text editor left open across launch still displays the old off state.
    // Echoing an untouched switch would silently undo automatic opening.
    const payloadSettings = {...next};
    if (next.booking_open === settings.booking_open) delete payloadSettings.booking_open;
    if (await saveToServer({ settings: payloadSettings })) {
        settings = next;
        showToast('Website text updated — customers see this now', 'success');
    }
}

// ---- Barber Schedules ----
// The shop hours above say when the door is open; these say who is behind the
// chair. A slot is only offered when both agree. Editing lives in the barber
// dialog on the Our Barbers page.

const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** A barber with no saved rota reads as off all week, not as a blank page. */
function rotaFor(name) {
    if (!Array.isArray(barberHours[name])) {
        barberHours[name] = WEEK.map(day => ({
            day, working: false, from: '10:00', to: '18:00',
            breakFrom: '13:30', breakTo: '14:00'
        }));
    }
    // Days can be missing if the sheet was edited by hand; fill the gaps.
    WEEK.forEach(day => {
        if (!barberHours[name].some(r => r.day === day)) {
            barberHours[name].push({
                day, working: false, from: '10:00', to: '18:00',
                breakFrom: '13:30', breakTo: '14:00'
            });
        }
    });
    return WEEK.map(day => barberHours[name].find(r => r.day === day));
}


// ---- Gallery ----
// Branding was fixed in markup/CSS, unlike gallery and team pictures. Keep
// individual settings so changing a logo cannot overwrite other CMS edits.
const BRAND_IMAGES = [
    {key:'hero_image', label:'Homepage background', fallback:'/assets/hero_bg_shop.jpg'},
    {key:'logo_black', label:'Dark logo (light background)', fallback:'/assets/logo-black.png', alpha:true},
    {key:'logo_white', label:'Light logo (dark background)', fallback:'/assets/logo-white.png', alpha:true}
];
let brandImageSaving = false;

function renderBrandLogos() {
    document.querySelectorAll('.logo-light, .brand-logo-light').forEach(el => {
        el.src = settings.logo_black || '/assets/logo-black.png';
    });
    document.querySelectorAll('.logo-dark, .brand-logo-dark').forEach(el => {
        el.src = settings.logo_white || '/assets/logo-white.png';
    });
}

function renderBrandImages() {
    const container = document.getElementById('brandImagesContainer');
    if (!container || brandImageSaving) return;
    container.innerHTML = BRAND_IMAGES.map(item => `<div class="data-card">
        <div class="data-card-header"><h3>${item.label}</h3></div>
        <div style="padding:20px">
            <img src="${escapeAttr(settings[item.key] || item.fallback)}" alt="${item.label}" style="display:block;width:100%;max-width:320px;height:180px;object-fit:contain;background:${item.key === 'logo_black' ? '#fafafa' : '#222'};border-radius:8px;margin-bottom:16px">
            <label>${item.alpha ? 'Choose a logo (transparent PNG recommended)' : 'Choose a background photo'}
                <input class="brand-image-upload" type="file" accept="image/*" onchange="handleBrandUpload(this, '${item.key}')">
            </label>
        </div></div>`).join('');
}

async function handleBrandUpload(input, key) {
    const item = BRAND_IMAGES.find(item => item.key === key);
    const file = input.files[0];
    if (!item || !file || brandImageSaving) return;
    input.value = '';
    brandImageSaving = true;
    input.disabled = true;
    try {
        const url = await uploadImage(file, !!item.alpha);
        if (!url || !await saveToServer({settings:{[key]:url}})) return;
        settings[key] = url;
        renderBrandLogos();
        showToast(item.label + ' saved to the website', 'success');
    } catch (err) {
        showToast('Could not confirm the image save. Refresh to check before trying again.', 'error');
    } finally {
        brandImageSaving = false;
        input.disabled = false;
        renderBrandImages();
    }
}

// The Experience photo used to be hard-coded on the public page, so gallery
// uploads could never change it. Save only its setting, and keep the confirmed
// preview if either upload or save fails; unrelated text/settings stay intact.
let experienceImageSaving = false;
function renderExperienceImage() {
    const preview = document.getElementById('experienceImagePreview');
    if (preview) preview.src = settings.about_image || '/assets/sussex_experience_1783438070840.jpg';
}

async function handleExperienceUpload(input) {
    if (experienceImageSaving) return;
    const file = input.files[0];
    if (!file) return;
    input.value = '';
    experienceImageSaving = true;
    input.disabled = true;
    const status = document.getElementById('experienceImageStatus');
    if (status) status.textContent = 'Uploading and saving photo…';
    try {
        const url = await uploadImage(file);
        if (!url || !await saveToServer({settings: {about_image: url}})) {
            if (status) status.textContent = 'Photo not saved. Please try again.';
            return;
        }
        settings.about_image = url;
        renderExperienceImage();
        if (status) status.textContent = 'Photo saved to the website.';
        showToast('Experience photo saved', 'success');
    } catch (err) {
        if (status) status.textContent = 'Could not confirm the save. Refresh to check before trying again.';
        showToast('Could not confirm the photo save', 'error');
    } finally {
        experienceImageSaving = false;
        input.disabled = false;
    }
}

function renderGallery() {
    renderExperienceImage();
    renderBrandImages();
    const container = document.getElementById('galleryContainer');
    if (!container) return;

    let html = galleryImages.map(img => `
        <div class="gallery-item">
            <img src="${escapeAttr(img.src)}" alt="${escapeAttr(img.name)}" onerror="this.style.display='none'">
            <div class="overlay">
                <button class="btn btn-danger btn-sm" onclick="deleteGalleryImage(${img.id})">${ICON_DELETE} Delete</button>
            </div>
        </div>
    `).join('');

    html += `
        <label class="gallery-upload" for="galleryUpload">
            <svg width="24" height="24" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"></path></svg>
            Upload Image
            <input type="file" id="galleryUpload" accept="image/*" style="display:none" onchange="handleGalleryUpload(this)">
        </label>
    `;

    container.innerHTML = html;
}

async function handleGalleryUpload(input) {
    const file = input.files[0];
    if (!file) return;
    input.value = '';   // let the same file be picked again after a failure

    const url = await uploadImage(file);
    if (!url) return;

    const newId = galleryImages.length > 0 ? Math.max(...galleryImages.map(g => g.id)) + 1 : 1;
    galleryImages.push({ id: newId, src: url, name: file.name });
    renderGallery();
    saveGallery();
}

function deleteGalleryImage(id) {
    if (confirm('Delete this image?')) {
        galleryImages = galleryImages.filter(g => g.id !== id);
        saveGallery();
        renderGallery();
        showToast('Image deleted', 'info');
    }
}



// ---- Barbers ----
/**
 * The order the shop offers a barber when the customer asked for nobody.
 *
 * Stored as a setting rather than taken from the order of the cards above: the
 * cards decide what the booking form looks like, and the owner should be able
 * to put their fastest barber first without moving them to the front of the
 * website. Anyone missing from the list is tried after everyone on it, so a
 * barber added this morning is bookable before this has been thought about.
 */
function barberPriority() {
    const known = barbers.map(b => String(b.name).trim())
        .filter(n => n && n !== ANY_BARBER);
    const saved = String(settings.barber_priority || '')
        .split(',').map(n => n.trim()).filter(n => known.includes(n));
    return saved.concat(known.filter(n => !saved.includes(n)));
}

function renderBarberPriority() {
    const container = document.getElementById('barberPriorityList');
    if (!container) return;

    const order = barberPriority();
    if (order.length === 0) {
        container.innerHTML = '<p class="report-empty">No barbers yet.</p>';
        return;
    }

    container.innerHTML = order.map((name, i) => `
        <div class="priority-row">
            <span class="priority-rank">${i + 1}</span>
            <span class="priority-name">${escapeHtml(name)}</span>
            <span class="priority-moves">
                <button class="btn btn-secondary btn-sm" ${i === 0 ? 'disabled' : ''}
                        onclick="moveBarberPriority(${i}, -1)" aria-label="Move up">↑</button>
                <button class="btn btn-secondary btn-sm" ${i === order.length - 1 ? 'disabled' : ''}
                        onclick="moveBarberPriority(${i}, 1)" aria-label="Move down">↓</button>
            </span>
        </div>`).join('');
}

async function moveBarberPriority(index, direction) {
    const order = barberPriority();
    const to = index + direction;
    if (to < 0 || to >= order.length) return;
    [order[index], order[to]] = [order[to], order[index]];

    const next = Object.assign({}, settings, { barber_priority: order.join(',') });
    // Drawn before the save so the list moves under the finger; the save is
    // what makes it true, and puts it back if the server refuses.
    settings = next;
    renderBarberPriority();

    if (await saveToServer({ settings: next })) {
        showToast('Order saved', 'success');
    } else {
        await fetchLiveCMS();
        renderBarberPriority();
    }
}

function renderBarbers() {
    renderTimeOffWarning();
    renderBarberPriority();
    const container = document.getElementById('barbersContainer');
    if (!container) return;

    // The server can take a moment to answer. Say so, rather than showing an
    // empty page that reads as "there are no barbers".
    if (!cmsLoaded) {
        container.innerHTML =
            '<p style="color:var(--text-muted);grid-column:1/-1">Loading barbers…</p>';
        return;
    }

    container.innerHTML = '';

    // A second "+ Add Barber" used to sit here as its own tile - the styled
    // button above the grid already does this, so it was the same action
    // offered twice, and the tile had no .add-new rule to centre its content,
    // which is why it rendered as a bare dark square with the label in the
    // corner.

    barbers.forEach((b, index) => {
        const name = String(b.name).trim();
        // Not a person to manage: it exists only so the booking form has a
        // "no preference" option, and it has no working days to show. Renaming
        // or deleting it here would silently break that option everywhere.
        if (name === ANY_BARBER) return;

        // Show the week at a glance, so the owner can see who covers which day
        // without opening every barber in turn.
        const on = rotaFor(name).filter(r => r.working).map(r => r.day.slice(0, 3));
        const summary = on.length ? on.join(' · ') : 'No days set';

        const item = document.createElement('div');
        item.className = 'gallery-item';
        item.style.position = 'relative';
        item.style.cursor = 'pointer';
        item.innerHTML = `
            ${b.image
                ? `<img src="${escapeAttr(b.image)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:4px;">`
                : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:var(--bg-input);border-radius:4px;color:var(--text-muted);font-size:32px;font-weight:600">${escapeHtml(name.charAt(0).toUpperCase())}</div>`}
            <div style="position:absolute;bottom:0;background:rgba(0,0,0,0.82);width:100%;padding:8px;text-align:center">
                <div style="color:var(--gold);font-size:14px;font-weight:bold">${escapeHtml(name)}</div>
                <div style="color:#bbb;font-size:11px;margin-top:2px">${escapeHtml(summary)}</div>
                ${b.onTeam === false
                    ? '<div style="color:#9ca3af;font-size:10px;margin-top:3px;letter-spacing:.04em">NOT ON THE WEBSITE</div>'
                    : ''}
            </div>
        `;
        item.onclick = () => openBarberModal(index);
        container.appendChild(item);
    });
}

// ---- One barber, one dialog ----
// Name, photo, the week they work and their time off are all edited here, so
// there is one place to look after a barber rather than three pages.

// Which barber the open dialog is editing, and a working copy of their rota so
// Close throws the edits away rather than half-applying them.
let editingBarberIndex = -1;
let draftRota = null;
let draftTimeOff = null;
let draftImage = '';
let barberSaving = false;

function openBarberModal(index) {
    if (barberSaving) return;
    const b = barbers[index];
    if (!b) return;
    editingBarberIndex = index;
    draftImage = b.image || '';
    // Deep copies: edits must not touch the live state until Save.
    draftRota = JSON.parse(JSON.stringify(rotaFor(b.name)));
    draftTimeOff = JSON.parse(JSON.stringify(timeOff.filter(t => t.barber === b.name)));

    document.getElementById('barberModalTitle').textContent = b.name || 'Edit Barber';
    document.getElementById('barberModalName').value = b.name || '';
    // Anything that is not exactly false is a yes, so a barber saved before
    // this switch existed is shown rather than quietly hidden.
    const onTeamBox = document.getElementById('barberModalOnTeam');
    if (onTeamBox) onTeamBox.checked = b.onTeam !== false;
    setBarberModalPhoto(draftImage);

    // "Any Available" is the no-preference option, not a person on the rota.
    const isPlaceholder = String(b.name).trim() === ANY_BARBER;
    document.getElementById('barberModalRota').style.display = isPlaceholder ? 'none' : '';
    document.getElementById('barberModalTimeOff').style.display = isPlaceholder ? 'none' : '';

    renderModalRota();
    renderModalTimeOff();
    document.getElementById('barberModal').classList.add('active');
}

function setBarberModalPhoto(url) {
    const img = document.getElementById('barberModalPhoto');
    if (!img) return;
    img.src = url || '';
    img.style.visibility = url ? 'visible' : 'hidden';
}

function closeBarberModal() {
    if (barberSaving) return;
    document.getElementById('barberModal').classList.remove('active');
    editingBarberIndex = -1;
    draftRota = null;
    draftTimeOff = null;
}

function renderModalRota() {
    const container = document.getElementById('barberModalRota');
    if (!container || !draftRota) return;

    container.innerHTML = draftRota.map((r, i) => `
        <div class="hours-row">
            <span class="day-name">${escapeHtml(r.day)}</span>
            <div class="time-inputs">
                ${r.working ? `
                    <input type="time" value="${escapeAttr(r.from || '')}"
                           onchange="updateDraftRota(${i}, 'from', this.value)">
                    <span style="color:var(--text-muted)">—</span>
                    <input type="time" value="${escapeAttr(r.to || '')}"
                           onchange="updateDraftRota(${i}, 'to', this.value)">
                    <div class="rota-break">
                    <div class="rota-break-heading"><span>Lunch break</span><button type="button" class="btn btn-secondary btn-sm" onclick="setDraftLunchBreak(${i})" aria-label="Set ${escapeAttr(r.day)} lunch break to 13:30–14:00" title="Set 13:30–14:00">Default</button></div>
                    <div class="rota-break-times">
                    <input type="time" aria-label="${escapeAttr(r.day)} lunch break start" value="${escapeAttr(r.breakFrom || '')}"
                           onchange="updateDraftRota(${i}, 'breakFrom', this.value)">
                    <span aria-hidden="true">–</span>
                    <input type="time" aria-label="${escapeAttr(r.day)} lunch break end" value="${escapeAttr(r.breakTo || '')}"
                           onchange="updateDraftRota(${i}, 'breakTo', this.value)">
                    </div>
                    </div>
                ` : '<span class="day-closed">Off</span>'}
            </div>
            <label class="toggle-switch">
                <input type="checkbox" ${r.working ? 'checked' : ''}
                       onchange="toggleDraftRotaDay(${i}, this.checked)">
                <span class="toggle-slider"></span>
            </label>
        </div>
    `).join('');
}

// Deliberate draft action: keep saved custom breaks until the owner changes them.
function setDraftLunchBreak(dayIndex) {
    draftRota[dayIndex].breakFrom = '13:30';
    draftRota[dayIndex].breakTo = '14:00';
    renderModalRota();
}

function updateDraftRota(dayIndex, field, value) {
    const row = draftRota[dayIndex];
    const before = row[field];
    row[field] = value;
    // A shift ending before it starts offers nothing, with nothing on screen
    // to explain why. The edit is put back rather than blanked: a working day
    // with a blank time is refused by the database, and refused along with
    // every other change in the same save.
    if (row.from && row.to && row.to <= row.from) {
        showToast('The end time must be after the start time', 'error');
        row[field] = before;
        renderModalRota();
        return;
    }
    if ((field === 'breakFrom' || field === 'breakTo') && row.breakFrom && row.breakTo && row.breakTo <= row.breakFrom) {
        row[field] = before;
        showToast('The break must end after it starts', 'error');
        renderModalRota();
        return;
    }
    if (row.working && !value) {
        showToast('A working day needs a start and an end time', 'error');
        row[field] = before;
        renderModalRota();
    }
    if (field === 'breakFrom' || field === 'breakTo') renderModalRota();
}

function toggleDraftRotaDay(dayIndex, isWorking) {
    const row = draftRota[dayIndex];
    row.working = isWorking;
    // Switching a day on with empty times would silently offer no slots.
    if (isWorking && !row.from) { row.from = '10:00'; row.to = '18:00'; }
    // A newly enabled day starts with lunch protected; retain custom times.
    if (isWorking && !row.breakFrom && !row.breakTo) {
        row.breakFrom = '13:30'; row.breakTo = '14:00';
    }
    renderModalRota();
}

function renderModalTimeOff() {
    const container = document.getElementById('barberModalTimeOff');
    if (!container || !draftTimeOff) return;

    if (draftTimeOff.length === 0) {
        container.innerHTML = '<p class="barber-time-off-empty">No time off added.</p>';
        return;
    }
    container.innerHTML = draftTimeOff.map((row, i) => `
        <div class="barber-time-off-card">
            <div class="barber-time-off-dates">
                <div class="form-group">
                    <label for="barberTimeOffFrom${i}">From</label>
                    <input id="barberTimeOffFrom${i}" type="date" value="${escapeAttr(row.from || '')}" onchange="updateDraftTimeOff(${i}, 'from', this.value)">
                </div>
                <div class="form-group">
                    <label for="barberTimeOffTo${i}">To</label>
                    <input id="barberTimeOffTo${i}" type="date" value="${escapeAttr(row.to || row.from || '')}" onchange="updateDraftTimeOff(${i}, 'to', this.value)">
                </div>
            </div>
            <div class="form-group">
                <label for="barberTimeOffNote${i}">Reason (optional)</label>
                <input id="barberTimeOffNote${i}" type="text" value="${escapeAttr(row.note || '')}" onchange="updateDraftTimeOff(${i}, 'note', this.value)">
            </div>
            <div class="barber-time-off-actions">
                <button type="button" class="btn btn-danger btn-sm" aria-label="Remove time off ${i + 1}" onclick="removeDraftTimeOff(${i})">Remove</button>
            </div>
        </div>
    `).join('');
}

function addTimeOffFor() {
    const today = new Date().toISOString().slice(0, 10);
    draftTimeOff.push({ barber: barbers[editingBarberIndex].name, from: today, to: today, note: '' });
    renderModalTimeOff();
}

function updateDraftTimeOff(index, field, value) {
    const row = draftTimeOff[index];
    row[field] = value;
    if (field === 'from' && row.to && row.to < value) row.to = value;
    if (field === 'to' && value < row.from) {
        showToast('The end date cannot be before the start date', 'error');
        row.to = row.from;
        renderModalTimeOff();
    }
}

function removeDraftTimeOff(index) {
    draftTimeOff.splice(index, 1);
    renderModalTimeOff();
}

function changeBarberPhoto() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const url = await uploadImage(file);
        if (!url) return;
        draftImage = url;
        setBarberModalPhoto(url);
    };
    input.click();
}

async function saveBarberModal() {
    if (barberSaving) return;
    const b = barbers[editingBarberIndex];
    if (!b) return;

    const newName = document.getElementById('barberModalName').value.trim();
    if (!newName) {
        showToast('A barber needs a name', 'error');
        return;
    }
    const clash = barbers.some((other, i) => i !== editingBarberIndex &&
        String(other.name).trim().toLowerCase() === newName.toLowerCase());
    if (clash) {
        showToast('Another barber already has that name', 'error');
        return;
    }

    const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
    if (draftTimeOff.some(t => !validDate(t.from) || !validDate(t.to || t.from) || (t.to || t.from) < t.from)) {
        showToast('Every time-off row needs valid start and end dates', 'error');
        return;
    }
    const oldName = String(b.name).trim();
    const onTeamBox = document.getElementById('barberModalOnTeam');
    // Build a detached proposal. Closing and mutating before the server
    // answered made a refused holiday look saved and lost the retry draft.
    const nextBarbers = barbers.map((other,i) => i === editingBarberIndex
        ? {...other,name:newName,image:draftImage,onTeam:onTeamBox ? onTeamBox.checked : true} : {...other});
    const nextHours = JSON.parse(JSON.stringify(barberHours));
    delete nextHours[oldName];
    nextHours[newName] = JSON.parse(JSON.stringify(draftRota));
    const nextTimeOff = timeOff.filter(t => t.barber !== oldName)
        .concat(draftTimeOff.map(t => ({...t,barber:newName})));
    barberSaving = true;
    const controls = document.querySelectorAll('#barberModal input, #barberModal button');
    controls.forEach(el => { el.disabled = true; });
    let saved = false, result = {};
    try {
        saved = await saveToServer({barbers:nextBarbers,barberHours:nextHours,timeOff:nextTimeOff}, data => {result=data;});
    } finally {
        barberSaving = false;
        controls.forEach(el => { el.disabled = false; });
    }
    if (!saved) return;
    barbers = nextBarbers;
    barberHours = nextHours;
    timeOff = nextTimeOff;
    closeBarberModal();
    renderBarbers();
    const count = result.timeOffConflictCount || 0;
    renderTimeOffWarning();
    fetchLiveBookings();
    showToast(count ? 'Saved. Existing bookings need your attention — see the notice.'
        : `${newName} updated — customers see this now`, count ? 'info' : 'success');
}

async function deleteBarberFromModal() {
    const b = barbers[editingBarberIndex];
    if (!b) return;
    if (!confirm(`Remove ${b.name}? Existing bookings are not affected.`)) return;

    const previous = {barbers: [...barbers], barberHours: {...barberHours}, timeOff: [...timeOff]};

    const name = String(b.name).trim();
    barbers = barbers.filter((_, i) => i !== editingBarberIndex);
    delete barberHours[name];
    timeOff = timeOff.filter(t => t.barber !== name);

    closeBarberModal();
    renderBarbers();

    if (await saveToServer({ barbers, barberHours, timeOff })) {
        showToast(`${name} removed`, 'success');
    } else {
        // Cancelling a leave-conflict review must undo the optimistic list
        // change too; the server rolled the whole request back.
        barbers = previous.barbers;
        barberHours = previous.barberHours;
        timeOff = previous.timeOff;
        renderBarbers();
    }
}

async function addBarber() {
    const name = prompt('Name of the new barber:');
    if (!name || !name.trim()) return;
    const clean = name.trim();
    if (barbers.some(b => String(b.name).trim().toLowerCase() === clean.toLowerCase())) {
        showToast('That barber is already on the list', 'error');
        return;
    }

    barbers.push({ name: clean, image: '' });
    // Every day off to start: a new barber is offered no appointments until
    // their week is filled in, rather than silently taking the shop's hours.
    barberHours[clean] = WEEK.map(day => ({
        day, working: false, from: '10:00', to: '18:00',
        breakFrom: '13:30', breakTo: '14:00'
    }));

    renderBarbers();
    if (await saveToServer({ barbers, barberHours })) {
        showToast(`${clean} added — set their working days`, 'success');
        openBarberModal(barbers.length - 1);
    }
}

// ---- Today ----

// ---- Reports ----
// The one page in the panel that is not for the staff. The figures are asked
// for with a PIN the server checks; nothing is drawn until it has answered.
//
// The PIN is held in memory and nowhere else. Putting it in sessionStorage
// would save the owner typing it after a refresh and hand it to anyone who
// opens the developer tools on the same phone, which is the person it is
// being kept from.
let reportsData = null;

// ---- The owner's lock --------------------------------------------------
// One PIN over the takings and over everything that changes what the shop is:
// prices, opening hours, the gallery, the website's words, the staff. The
// diary is not behind it — that is the work, and everyone who signs in does it.
//
// The PIN is typed once and never kept. What is kept is a pass the server
// signs, good for ten minutes: it cannot be read back into a PIN, cannot be
// extended, and stops working on its own. sessionStorage so it survives the
// pull-to-refresh that happens by accident while scrolling a rota, and dies
// with the tab.
const OWNER_PAGES = ['services', 'hours', 'gallery', 'cms', 'barbers', 'reports'];
const UNLOCK_KEY = 'sussex_admin_unlock';

/** The live pass, or '' when there is none or it has run out. */
function unlockPass() {
    try {
        const raw = sessionStorage.getItem(UNLOCK_KEY);
        if (!raw) return '';
        const held = JSON.parse(raw);
        if (!held || !held.pass || Date.now() >= held.until) {
            sessionStorage.removeItem(UNLOCK_KEY);
            return '';
        }
        return held.pass;
    } catch (err) {
        return '';
    }
}

const isUnlocked = () => Boolean(unlockPass());

/** Sign every owner-only request with the pass, whatever else it carries. */
const asOwner = payload => Object.assign({ unlockPass: unlockPass() }, payload);

function forgetUnlock() {
    try { sessionStorage.removeItem(UNLOCK_KEY); } catch (err) { /* nothing to forget */ }
    reportsData = null;
}

// The windows a section can be downloaded over. The page itself always asks
// for twelve; these are for the file.
const REPORT_WINDOWS = [1, 3, 6, 12];

/**
 * Each downloadable section: its columns, and how to read a row of it out of
 * a report.
 *
 * Written once here rather than beside each card, so a column added to a
 * table and a column added to its download cannot drift apart.
 */
const REPORT_SECTIONS = {
    months: {
        file: 'trade-by-month',
        columns: ['Month', 'Appointments', 'Takings (EUR)'],
        rows: d => d.months.map(m => [m.month, m.appointments, m.revenue])
    },
    barbers: {
        file: 'barbers',
        columns: ['From', 'To', 'Barber', 'Appointments', 'Minutes in the chair',
                  'Takings (EUR)'],
        rows: d => d.barbers.window.map(b =>
            [d.window.from, d.asAt, b.barber, b.appointments, b.minutes, b.revenue])
    },
    services: {
        file: 'services',
        columns: ['From', 'To', 'Service', 'Appointments', 'Takings (EUR)'],
        rows: d => d.services.map(s =>
            [d.window.from, d.asAt, s.service, s.appointments, s.revenue])
    },
    weekdays: {
        file: 'busiest-days',
        columns: ['From', 'To', 'Day', 'Appointments'],
        rows: d => d.weekdays.map(w => [d.window.from, d.asAt, w.day, w.appointments])
    },
    hours: {
        file: 'busiest-times',
        columns: ['From', 'To', 'Hour', 'Appointments'],
        rows: d => d.hours.map(h =>
            [d.window.from, d.asAt, String(h.hour).padStart(2, '0') + ':00', h.appointments])
    },
    // One row, so it needs the period on it or the numbers mean nothing: 96
    // customers who came in once reads very differently over a month than over
    // a year.
    loyalty: {
        file: 'customers-coming-back',
        columns: ['From', 'To', 'Been in once', 'Been in more than once',
                  'Average visits each'],
        rows: d => [[d.window.from, d.asAt, d.loyalty.onceOnly,
                     d.loyalty.returning, d.loyalty.averageVisits]]
    },
    // The visit counter is a single running number with no dates behind it, so
    // it cannot be cut to a window. The column headings say which figures move
    // with the period and which do not, because a file that does not say is a
    // file someone will quote wrongly a month later.
    reach: {
        file: 'cancellations-and-reach',
        columns: ['From', 'To', 'Cancelled in period',
                  'Share of what was booked in period (%)',
                  'Visits to the website (all time)',
                  'Visits that booked (all time, %)'],
        rows: d => [[d.window.from, d.asAt, d.window.cancelled, d.window.cancelledShare,
                     d.lifetime.siteVisits, d.lifetime.bookedShare]]
    },
    summary: {
        file: 'summary',
        columns: ['From', 'To', 'Months', 'Appointments', 'Takings (EUR)',
                  'Customers', 'Cancelled', 'This month appointments',
                  'This month takings (EUR)', 'New customers this month',
                  'Booked ahead', 'Booked ahead takings (EUR)'],
        rows: d => [[
            d.window.from, d.asAt, d.window.months,
            d.window.appointments, d.window.revenue, d.window.customers,
            d.window.cancelled,
            d.thisMonth.appointments, d.thisMonth.revenue, d.thisMonth.newCustomers,
            d.upcoming.appointments, d.upcoming.revenue
        ]]
    }
};

/**
 * The keypad, or the page behind it.
 *
 * One gate for six pages. Which page is being unlocked is remembered so the
 * owner lands back on it rather than on whichever one the gate happens to
 * live in.
 */
const OWNER_GATE_LINES = {
    services: 'What the shop charges.',
    hours: 'When the shop is open.',
    gallery: 'The photographs on the website.',
    cms: 'The words on the website.',
    barbers: 'Who works here, and when.',
    reports: 'What the shop has taken, and who brought it in.'
};

function renderOwnerGate(page) {
    const gate = document.getElementById('ownerGate');
    if (!gate) return;

    // The keypad belongs to the six pages behind the lock. On the diary it has
    // no business being there at all — that is the work, and everyone who
    // signs in does it.
    const wanted = OWNER_PAGES.includes(page) && !isUnlocked();
    gate.style.display = wanted ? '' : 'none';

    const body = document.getElementById('page-' + page);
    if (body) body.classList.toggle('is-locked', wanted);

    if (!wanted) return;

    // Say what is behind it. One keypad for six pages reads as a wall unless
    // it names the one that was actually asked for.
    const line = gate.querySelector('p:not(.pin-note)');
    if (line) line.textContent = OWNER_GATE_LINES[page] || 'The owner’s pages.';

    const field = document.getElementById('ownerPin');
    if (field) field.value = '';
    const error = document.getElementById('ownerPinError');
    if (error) error.classList.remove('is-shown');
}

let reportsFetchInFlight = false;

function renderReports() {
    const content = document.getElementById('reportsContent');
    if (!content) return;

    if (!isUnlocked()) {
        content.innerHTML = '';   // nothing of the figures left behind the lock
        return;
    }

    // Unlocked, but the figures have not been asked for yet — which is the
    // ordinary case when the PIN was typed on another page. This used to draw
    // nothing at all: no keypad, because the lock was open, and no report,
    // because only unlocking *here* had ever fetched one.
    if (!reportsData) {
        if (!reportsFetchInFlight) {
            content.innerHTML = '<p class="report-empty">Loading…</p>';
            refreshReports();
        }
        return;
    }

    content.innerHTML = reportsMarkup(reportsData);
}

// Both Management and booking edits trade the same PIN for the same pass.
// The editor formerly sent whitespace verbatim while Management trimmed it.
function requestOwnerUnlock(pin) {
    return apiPost({action:'unlock', password:adminPassword, pin:String(pin || '').trim()});
}

/** Ask the server for the ten-minute pass, then show whatever was locked. */
async function submitOwnerPin(e) {
    if (e) e.preventDefault();
    const field = document.getElementById('ownerPin');
    const error = document.getElementById('ownerPinError');
    const pin = field ? field.value.trim() : '';
    if (!pin) return;

    error.classList.remove('is-shown');
    try {
        const result = await requestOwnerUnlock(pin);
        if (result.status !== 'success') {
            // "Unauthorized" here is not about the PIN at all — it is the panel
            // password being refused, which means this session is no longer one
            // the server accepts. Passing that word through put it under a PIN
            // box, where the only thing it could be read as was "wrong PIN",
            // and no amount of retyping the right PIN would ever change it.
            const stale = /unauthorized/i.test(result.message || '');
            error.textContent = stale
                ? 'Your sign-in has expired. Log out and sign in again.'
                : (result.message || 'That PIN is not right');
            error.classList.add('is-shown');
            field.value = '';
            if (!stale) field.focus();
            return;
        }
        sessionStorage.setItem(UNLOCK_KEY,
            JSON.stringify({ pass: result.unlockPass, until: result.until }));
        // The pass alone does not draw the page; the page it was asked for
        // does. Reports fetches its own figures from there — it has to, since
        // the PIN is as often typed on another page as on that one.
        renderOwnerGate(currentPage);
        renderPage(currentPage);
    } catch (err) {
        console.error('Unlock failed', err);
        error.textContent = 'Could not reach the server. Please try again.';
        error.classList.add('is-shown');
    }
}

/** Put the lock back, on every page at once. */
function lockOwnerPages() {
    forgetUnlock();
    renderOwnerGate(currentPage);
    renderPage(currentPage);
}

/**
 * One section of the report, over one window, as a file.
 *
 * The figures are asked for again rather than sliced out of what is on screen.
 * The page holds twelve months of totals; three months of them is not the
 * first three rows of that, and a barber's three-month takings are not a
 * subtraction anyone should be doing in a browser.
 */
async function downloadReportSection(section, months) {
    closeDownloadMenus();
    const spec = REPORT_SECTIONS[section];
    if (!spec || !isUnlocked()) return;

    let data = reportsData;
    if (!data || data.window.months !== months) {
        showToast('Preparing the file…', 'info');
        try {
            const result = await apiPost(asOwner({
                action: 'reports', password: adminPassword, months
            }));
            if (result.status !== 'success') {
                showToast(result.message || 'Could not build that file', 'error');
                return;
            }
            data = result;
        } catch (err) {
            console.error('Report download failed', err);
            showToast('Could not reach the server', 'error');
            return;
        }
    }

    const rows = spec.rows(data);
    if (rows.length === 0) {
        showToast('Nothing recorded in that period', 'error');
        return;
    }

    downloadCSV(`sussex-${spec.file}-${months}m-${data.asAt}.csv`,
                [spec.columns].concat(rows));
    showToast('Downloaded', 'success');
}

/**
 * Rows to a file the spreadsheet will open.
 *
 * Every field is quoted and its quotes doubled — a service called
 * 4" Clipper Cut, or any name with a comma in it, otherwise shifts every
 * column after it by one and the file reads as nonsense.
 */
function downloadCSV(filename, rows) {
    const body = rows
        .map(row => row.map(cell => `"${csvSafe(cell).replace(/"/g, '""')}"`).join(','))
        .join('\r\n');

    // A Blob, not a data: URI. encodeURI() on a long report is slow and silently
    // mangles anything outside Latin-1; a barber called Þór is not an edge case
    // worth losing a file over.
    const blob = new Blob(['﻿' + body], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

/**
 * A cell Excel will show as text, never run as a formula.
 *
 * The customer name is typed by anyone on the public form, and quoting a
 * field does not stop a spreadsheet treating `=HYPERLINK(...)` in it as a
 * formula once the owner opens the export. A leading apostrophe makes it text.
 * A phone number such as +31 6 1234 5678 is left alone: it is only digits.
 */
function csvSafe(cell) {
    const text = String(cell == null ? '' : cell);
    if (/^[=@\t\r]/.test(text)) return "'" + text;
    if (/^[+-]/.test(text) && !/^[+-][\d\s().-]*$/.test(text)) return "'" + text;
    return text;
}

async function refreshReports() {
    if (!isUnlocked() || reportsFetchInFlight) return;
    reportsFetchInFlight = true;
    try {
        const result = await apiPost(asOwner({ action: 'reports', password: adminPassword }));
        if (result.status === 'success') {
            reportsData = result;
        } else {
            // A refused answer must not leave "Loading…" on screen for ever.
            const content = document.getElementById('reportsContent');
            if (content) {
                content.innerHTML = `<p class="report-empty">${escapeHtml(result.message ||
                    'Could not load the reports.')}</p>`;
            }
            // The pass has run out, or was never good. Put the keypad back.
            if (result.locked) { lockOwnerPages(); return; }
        }
    } catch (err) {
        console.error('Could not refresh the reports', err);
        const content = document.getElementById('reportsContent');
        if (content) content.innerHTML = '<p class="report-empty">Could not reach the server.</p>';
    } finally {
        reportsFetchInFlight = false;
    }
    if (reportsData) renderReports();
}

const euros = v => '€' + Number(v || 0).toLocaleString('en-GB',
    { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 195 -> "3h 15m". Minutes alone stop meaning anything past about a hundred. */
function asHours(minutes) {
    const total = Math.round(Number(minutes) || 0);
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (!h) return m + 'm';
    return m ? `${h}h ${m}m` : `${h}h`;
}

/** "2026-08" -> "Aug 2026", which is what a person reads a chart in. */
function monthLabel(key) {
    const [year, month] = String(key).split('-');
    const names = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${names[Number(month) - 1] || month} ${year}`;
}

function statCard(colour, value, label, note) {
    return `
        <div class="stat-card ${colour}">
            <div class="stat-value">${escapeHtml(value)}</div>
            <div class="stat-label">${escapeHtml(label)}</div>
            ${note ? `<div class="stat-note">${escapeHtml(note)}</div>` : ''}
        </div>`;
}

/**
 * The same tile, with what it was last time underneath.
 *
 * A number on its own says nothing. 255 euros this month is good news or bad
 * depending entirely on what last month was, and the owner should not have to
 * remember. The comparison is against the same point in the earlier period —
 * a Tuesday against a Tuesday — or every week would look like a collapse until
 * Sunday.
 */
function statCardVs(colour, value, label, now, before, period) {
    return `
        <div class="stat-card ${colour}">
            <div class="stat-value">${escapeHtml(value)}</div>
            <div class="stat-label">${escapeHtml(label)}</div>
            ${changeNote(now, before, period)}
        </div>`;
}

/**
 * "▲ 18% on last month", and the four cases where a percentage would lie.
 *
 * `period` is the thing being compared against — "last month", "last week" —
 * so each sentence can be built to read properly rather than having one
 * phrase bolted onto the end of all of them.
 */
function changeNote(now, before, period) {
    const then = Number(before) || 0;
    const value = Number(now) || 0;
    const say = (text, mood) => `<div class="stat-note${mood ? ' ' + mood : ''}">${escapeHtml(text)}</div>`;

    if (!then && !value) return say(`nothing this period, nor ${period}`);
    // Something over nothing is not a percentage anybody can use.
    if (!then) return say(`nothing at all ${period}`, 'is-up');
    if (!value) return say(`nothing yet — ${period} it was there`, 'is-down');

    const change = Math.round(((value - then) / then) * 100);
    if (change === 0) return say(`level with ${period}`);
    const mood = change > 0 ? 'is-up' : 'is-down';
    const arrow = change > 0 ? '▲' : '▼';
    return say(`${arrow} ${Math.abs(change)}% on ${period}`, mood);
}

/**
 * A bar per row, drawn with a div rather than a chart library.
 *
 * The panel has no third-party scripts and the site's CSP does not allow any,
 * so this is not a shortcut around one — it is the only kind of chart that can
 * ship here. Widths are a percentage of the largest value, so a quiet month is
 * a short bar and not an empty one.
 */
function barRows(rows, valueOf, labelOf, textOf) {
    const peak = Math.max(1, ...rows.map(valueOf));
    return `<div class="bar-list">${rows.map(row => `
        <div class="bar-row">
            <span class="bar-label">${escapeHtml(labelOf(row))}</span>
            <span class="bar-track"><span class="bar-fill" style="width:${(valueOf(row) / peak) * 100}%"></span></span>
            <span class="bar-value">${escapeHtml(textOf(row))}</span>
        </div>`).join('')}</div>`;
}

/**
 * A card, and the download that belongs to it.
 *
 * `section` names which table of the report the file should hold. The window
 * is asked for at the moment of downloading rather than being a setting on
 * the page: the owner wants twelve months on screen and last month in a file
 * far more often than they want the page rewound.
 */
function reportsCard(section, title, body, aside) {
    return `
        <div class="data-card report-card">
            <div class="data-card-header">
                <h3>${escapeHtml(title)}</h3>
                <span class="report-header-right">
                    ${aside ? `<span class="report-aside">${escapeHtml(aside)}</span>` : ''}
                    ${section ? downloadMenu(section) : ''}
                </span>
            </div>
            <div class="report-body">${body}</div>
        </div>`;
}

/** The arrow, and the four windows behind it. */
function downloadMenu(section) {
    const options = REPORT_WINDOWS.map(months =>
        `<button type="button" role="menuitem" onclick="downloadReportSection('${section}', ${months})">
            ${months === 1 ? 'Last month' : 'Last ' + months + ' months'}
        </button>`).join('');
    return `
        <span class="download-menu">
            <button type="button" class="btn btn-secondary btn-sm download-btn"
                    aria-haspopup="true" aria-expanded="false"
                    title="Download this section"
                    onclick="toggleDownloadMenu(this)">
                <svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v12m0 0l-4-4m4 4l4-4M4 20h16"></path></svg>
            </button>
            <span class="download-options" role="menu" hidden>${options}</span>
        </span>`;
}

function toggleDownloadMenu(button) {
    const menu = button.parentElement.querySelector('.download-options');
    const opening = menu.hidden;
    closeDownloadMenus();
    menu.hidden = !opening;
    button.setAttribute('aria-expanded', String(opening));
}

function closeDownloadMenus() {
    document.querySelectorAll('.download-options').forEach(m => { m.hidden = true; });
    document.querySelectorAll('.download-btn').forEach(b => b.setAttribute('aria-expanded', 'false'));
}
// A menu that only closes when you pick something is a menu you cannot leave.
document.addEventListener('click', e => {
    if (!e.target.closest('.download-menu')) closeDownloadMenus();
});

const EMPTY_NOTE = '<p class="report-empty">Nothing recorded yet.</p>';

/**
 * Who did the work, and what it came to.
 *
 * The share is of the takings rather than of the appointments: a barber doing
 * six beard trims and one doing four skin fades are not the same afternoon,
 * and the appointment count on its own says they are.
 */
function barberTable(rows) {
    if (rows.length === 0) return EMPTY_NOTE;
    const total = rows.reduce((sum, r) => sum + r.revenue, 0);
    return `
        <div class="table-responsive">
            <table>
                <thead><tr>
                    <th>Barber</th><th>Appointments</th><th>In the chair</th>
                    <th>Takings</th><th>Share</th>
                </tr></thead>
                <tbody>${rows.map(r => {
                    const share = total > 0 ? Math.round((r.revenue / total) * 100) : 0;
                    return `
                    <tr>
                        <td class="cell-strong">${escapeHtml(r.barber)}</td>
                        <td>${r.appointments}</td>
                        <td class="cell-nowrap">${escapeHtml(asHours(r.minutes))}</td>
                        <td class="cell-nowrap">${escapeHtml(euros(r.revenue))}</td>
                        <td>
                            <span class="share-cell">
                                <span class="share-track"><span class="share-fill" style="width:${share}%"></span></span>
                                <span class="share-value">${share}%</span>
                            </span>
                        </td>
                    </tr>`;
                }).join('')}
                </tbody>
            </table>
        </div>`;
}

/**
 * A section that stays shut until it is wanted.
 *
 * The page was eight cards deep before anything could be read, which on a
 * phone is a lot of scrolling to reach a number nobody was looking for. The
 * headline and the barbers are always open; the rest answer questions that
 * come up once a month.
 */
function reportsDetail(section, title, body, aside) {
    return `
        <details class="report-detail">
            <summary>
                <span class="detail-title">${escapeHtml(title)}</span>
                ${aside ? `<span class="report-aside">${escapeHtml(aside)}</span>` : ''}
            </summary>
            <div class="report-body">
                ${section ? `<div class="detail-download">${downloadMenu(section)}</div>` : ''}
                ${body}
            </div>
        </details>`;
}

function reportsMarkup(d) {
    const busiestHours = d.hours.filter(h => h.appointments > 0);
    const since = `since ${d.window.from}`;
    const c = d.compare;

    return `
        <div class="report-toolbar">
            <span class="report-asat">Everything up to ${escapeHtml(d.asAt)}</span>
            <span class="report-toolbar-actions">
                ${downloadMenu('summary')}
                <button class="btn btn-secondary btn-sm" onclick="refreshReports()">Refresh</button>
                <button class="btn btn-secondary btn-sm" onclick="lockOwnerPages()">Lock</button>
            </span>
        </div>

        <!-- The four numbers the owner opened the page for. Money first,
             because that is the question; each against the same point in the
             period before, because a number with nothing beside it cannot be
             read as good or bad. -->
        <div class="stats-grid">
            ${statCardVs('gold', euros(d.thisMonth.revenue), 'Taken this month',
                         d.thisMonth.revenue, c.lastMonthSoFar.revenue, 'last month')}
            ${statCardVs('green', euros(c.thisWeek.revenue), 'Taken this week',
                         c.thisWeek.revenue, c.lastWeekSoFar.revenue, 'last week')}
            ${statCardVs('blue', String(d.thisMonth.appointments), 'Appointments this month',
                         d.thisMonth.appointments, c.lastMonthSoFar.appointments, 'last month')}
            ${statCard('orange', String(d.upcoming.appointments), 'Booked ahead',
                       `${euros(d.upcoming.revenue)} still to come in`)}
        </div>

        <p class="report-footnote">
            This month and this week are compared with the same number of days
            into the last one — ${escapeHtml(c.lastMonthSoFar.from)} to
            ${escapeHtml(c.lastMonthSoFar.to)}, and
            ${escapeHtml(c.lastWeekSoFar.from)} to ${escapeHtml(c.lastWeekSoFar.to)}.
            Last month finished on ${escapeHtml(euros(c.lastMonth.revenue))} from
            ${c.lastMonth.appointments} appointments.
        </p>

        ${reportsCard(null, 'Who did the work', barberTable(d.barbers.thisMonth),
            `this month, since ${d.thisMonth.from}`)}

        <!-- Everything below is opened when it is asked for. -->
        <h3 class="report-more">More detail</h3>

        ${reportsDetail('months', 'Month by month',
            d.months.length === 0 ? EMPTY_NOTE : barRows(d.months,
                m => m.revenue, m => monthLabel(m.month),
                m => `${euros(m.revenue)} · ${m.appointments}`),
            'takings, and appointments')}

        ${reportsDetail('barbers', 'Barbers over the whole period',
            barberTable(d.barbers.window), since)}

        ${reportsDetail('services', 'What sells',
            d.services.length === 0 ? EMPTY_NOTE : barRows(d.services,
                s => s.appointments, s => s.service,
                s => `${s.appointments} · ${euros(s.revenue)}`),
            `top ten ${since}`)}

        ${reportsDetail('weekdays', 'Busiest days',
            barRows(d.weekdays, w => w.appointments, w => w.day, w => String(w.appointments)),
            since)}

        ${reportsDetail('hours', 'Busiest times',
            busiestHours.length === 0 ? EMPTY_NOTE : barRows(busiestHours,
                h => h.appointments,
                h => String(h.hour).padStart(2, '0') + ':00',
                h => String(h.appointments)),
            since)}

        ${reportsDetail('loyalty', 'Customers', `
            <div class="stats-grid">
                ${statCard('blue', String(d.loyalty.returning), 'Been in more than once')}
                ${statCard('orange', String(d.loyalty.onceOnly), 'Been in once')}
                ${statCard('green', String(d.thisMonth.newCustomers), 'New this month')}
                ${statCard('gold', String(d.lifetime.customers), 'Customers in all',
                           'every number the shop has ever taken')}
            </div>`,
            since)}

        ${reportsDetail('reach', 'Cancellations, and the website', `
            <div class="stats-grid">
                ${statCard('orange', String(d.window.cancelled), 'Cancelled',
                           d.window.cancelledShare + '% of what was booked')}
                ${statCard('blue', String(d.lifetime.siteVisits), 'Visits to the website',
                           'all time — the counter has never been reset')}
                ${statCard('green', d.lifetime.bookedShare + '%', 'Visits that booked',
                           'a page load counts as a visit, so read it as a trend')}
                ${statCard('gold', euros(d.lifetime.revenue), 'Taken in all',
                           `${d.lifetime.appointments} appointments, all time`)}
            </div>`,
            since)}
    `;
}

// ---- Live Bookings & Weekly Planner Engine ----
let currentWeekOffset = 0;

let bookingsFetchInFlight = false;

/**
 * Keep the customer reminders going while the panel is open.
 *
 * They are supposed to come from a scheduler. GitHub Actions is meant to call
 * the same round every quarter of an hour and did not run once in twelve hours
 * across two schedules — which is documented behaviour rather than a fault: a
 * scheduled run "can be delayed during periods of high load" and at peak times
 * "may not run at all". For an email that has to arrive an hour before an
 * appointment, best-effort is not a schedule.
 *
 * So the panel carries it too, and the fit is better than it sounds: this is
 * open behind the counter through exactly the hours reminders are wanted, and
 * a shop with nobody looking at the diary has no appointments to remind
 * anybody about.
 *
 * Nothing is shown for it. A barber did not ask for this and must never be
 * told about it — not when it works, and not when it fails. It is housekeeping
 * that happens to run in their browser. The server decides who to write to and
 * records who has been written to, so two triggers arriving together send one
 * email between them.
 */
const REMINDER_CHECK_MINUTES = 5;

async function keepRemindersRunning() {
    if (!adminPassword) return;
    try {
        await apiPost({ action: 'runReminders', password: adminPassword });
    } catch (err) {
        // Deliberately silent. The scheduler is the other way this happens,
        // and a barber cannot act on this failing.
    }
}

function startReminderChecks() {
    keepRemindersRunning();
    setInterval(keepRemindersRunning, REMINDER_CHECK_MINUTES * 60 * 1000);
    // A panel left open overnight has a browser that suspended its timers. The
    // first thing that happens when the shop picks it up again is a check.
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) keepRemindersRunning();
    });
}

async function fetchLiveBookings() {
    // One at a time. The backend is slow enough that a second call started
    // before the first returns only makes both slower.
    if (bookingsFetchInFlight) return;
    // The diary carries every customer's name and phone number, so the server
    // only hands it over with the password. Nothing to ask for until sign-in.
    if (!adminPassword) return;
    bookingsFetchInFlight = true;
    try {
        const data = await apiPost({ action: 'allBookings', password: adminPassword });
        if (data && data.status === 'error') {
            console.error('Bookings refused:', data.message);
            showToast(data.message === 'Unauthorized'
                ? 'Session expired — please sign in again'
                : 'Could not load bookings', 'error');
            return;
        }
        if (Array.isArray(data)) {
            // No price. The server stopped sending one to the panel: the
            // takings are behind the PIN on Reports, and everyone who works
            // the diary shares this password.
            bookings = data.map((b, idx) => ({
                id: 'BK-' + (100 + idx),
                bookingId: b.id,
                customerName: b.name || 'Customer',
                customerPhone: b.phone || '',
                serviceName: b.service || 'Haircut',
                barberName: b.barber || 'Any',
                flexible: b.flexible===true,
                date: b.date || '',
                time: b.time || '',
                bookedAt: b.bookedAt || '',
                // 'shop' when somebody in the panel wrote it down. Worth
                // showing: a wrong number on a booking the customer typed is
                // theirs to have mistyped, and one on a booking we took over
                // the phone is ours to have misheard — and only one of those
                // is worth ringing back about.
                source: b.source || 'web',
                // Whether a reminder can reach them, not the address itself.
                hasEmail: b.hasEmail === true,
                status: 'Confirmed'
            }));
            saveBookings();
            updateUpcomingBadge();
            renderBarberFilters();
            renderBookings();
            renderWeeklyPlannerGrid();
            renderTimeOffWarning();
        }
    } catch (e) {
        console.error("Failed to fetch live bookings", e);
    } finally {
        bookingsFetchInFlight = false;
    }
}

/** The Week page: the dropdown, then the grid it filters. */
function renderWeek() {
    renderBarberFilters();
    renderWeeklyPlannerGrid();
}

/**
 * The count on the Bookings tab in the sidebar.
 *
 * Appointments still to come, for whoever is being looked at — a barber who
 * has picked their own name wants their own number there, not the shop's.
 */
function updateUpcomingBadge() {
    const badge = document.getElementById('pendingBadge');
    if (!badge) return;
    const upcoming = forChosenBarber(bookings).filter(b => b.date >= today()).length;
    badge.textContent = upcoming;
    badge.style.display = upcoming > 0 ? 'inline' : 'none';
}

function navigateWeek(offsetDir) {
    if (offsetDir === 0) {
        currentWeekOffset = 0;
    } else {
        currentWeekOffset += offsetDir;
    }
    renderWeeklyPlannerGrid();
}

function getMondayOfOffsetWeek(offsetWeeks) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const day = today.getDay();
    const diff = today.getDate() - day + (day === 0 ? -6 : 1); // Monday
    const monday = new Date(today.setDate(diff));
    monday.setDate(monday.getDate() + (offsetWeeks * 7));
    return monday;
}

function formatDateISO(date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function formatDateShort(date) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}`;
}

function renderWeeklyPlannerGrid() {
    const container = document.getElementById('weeklyGridContainer');
    const titleEl = document.getElementById('plannerWeekTitle');
    const captionEl = document.getElementById('weekCaption');

    if (!container) return;

    const monday = getMondayOfOffsetWeek(currentWeekOffset);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    if (titleEl) {
        // Month names distinguish date/month ordering; include both months
        // (and years) when the week crosses a boundary.
        const label = d => d.toLocaleDateString('en-GB', {day:'numeric',month:'short',year:'numeric'});
        titleEl.textContent = `${label(monday)} – ${label(sunday)}`;
    }

    const mine = forChosenBarber(bookings);
    const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const weekDays = [];

    for (let i = 0; i < 7; i++) {
        const d = new Date(monday);
        d.setDate(monday.getDate() + i);
        const iso = formatDateISO(d);
        const dayBookings = mine.filter(b => b.date === iso);
        // This used to treat the seventh column as Sunday and Sunday as always
        // closed, which stopped being true the moment the owner changed the
        // shop's day off in Working Hours.
        const shopDay = hours.find(h => h.day === dayNames[i]);
        weekDays.push({
            name: dayNames[i],
            dateObj: d,
            iso: iso,
            bookings: dayBookings,
            closed: shopDay ? shopDay.open !== true : false
        });
    }

    let weekTotal = 0;

    const html = weekDays.map(dayData => {
        weekTotal += dayData.bookings.length;
        const countText = dayData.bookings.length === 1 ? '1 booking' : `${dayData.bookings.length} bookings`;

        let body;
        if (dayData.bookings.length === 0) {
            body = `<div class="planner-empty${dayData.closed ? ' is-closed' : ''}">${dayData.closed ? 'Closed' : 'No bookings'}</div>`;
        } else {
            const sorted = [...dayData.bookings].sort((a, b) => a.time.localeCompare(b.time));
            body = sorted.map(b => `
                <div class="planner-card">
                    <div class="planner-card-top">
                        <span class="planner-card-time">${escapeHtml(b.time)}</span>
                        <button onclick="cancelBookingById('${escapeAttr(b.id)}')" class="planner-card-cancel" aria-label="Cancel booking">
                            <svg width="12" height="12" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M6 18L18 6M6 6l12 12"></path></svg>
                        </button>
                    </div>
                    <div class="planner-card-name">${escapeHtml(b.customerName)}</div>
                    <div class="planner-card-detail">${escapeHtml(b.serviceName)}${b.barberName ? ' · ' + escapeHtml(b.barberName) : ''}${b.flexible ? ' · Any Available' : ''}</div>
                    ${b.customerPhone ? `<a class="planner-card-phone" href="tel:${encodeURIComponent(b.customerPhone)}">${escapeHtml(b.customerPhone)}</a>` : ''}
                </div>`).join('');
        }

        return `
            <div class="planner-day-col${dayData.closed ? ' is-closed' : ''}">
                <div class="planner-day-header">
                    <div class="planner-day-name">${dayData.name}</div>
                    <div class="planner-day-date">${formatDateShort(dayData.dateObj)}</div>
                    <div class="planner-day-count">${countText}</div>
                </div>
                <div class="planner-day-body">${body}</div>
            </div>`;
    }).join('');

    container.innerHTML = html;
    if (captionEl) captionEl.textContent = listCaption(weekTotal, 'booking');
}

/** Cancel by the id the panel gave the booking, so no customer-typed text is
 *  ever spliced into an onclick attribute. */
async function cancelBookingById(id) {
    const b = bookings.find(x => x.id === id);
    if (!b) return;

    const who = b.customerName || 'this booking';
    if (!confirm(`Cancel ${who} on ${b.date} at ${b.time}?`)) return;

    showToast('Canceling booking...', 'info');

    // Drop it locally first so the grid reacts at once; the re-sync below is
    // what makes it true.
    bookings = bookings.filter(x => x.id !== id);
    renderBookings();
    renderWeeklyPlannerGrid();
    updateUpcomingBadge();

    try {
        const result = await apiPost({
            action: 'cancelBooking',
            password: adminPassword,
            id: Number(b.bookingId)
        });

        if (result.status === 'success') {
            showToast('Booking canceled successfully!', 'success');
        } else {
            // The optimistic removal above was wrong — put the real list back.
            showToast(result.message || 'Could not cancel that booking', 'error');
        }
    } catch (e) {
        console.error("Cancel failed", e);
        showToast('Could not reach the server — nothing was canceled', 'error');
    } finally {
        // Always re-sync: the server decides what the schedule really is.
        fetchLiveBookings();
    }
}

// ---- CSV Export Engine ----
function exportBookingsCSV() {
    if (!bookings || bookings.length === 0) {
        showToast('No bookings available to export', 'error');
        return;
    }

    // Exactly what is on the page — the same barber, the same period. A file
    // that quietly holds more than the list it was taken from is worse than no
    // file. No price column either: the takings are behind the PIN, and a
    // spreadsheet leaves the building.
    const rows = visibleBookings();
    if (rows.length === 0) {
        showToast('Nothing to export for that filter', 'error');
        return;
    }

    // Through downloadCSV(), the same as the reports. This built a data: URI by
    // hand and ran it through encodeURI(), which is slow on a long diary and
    // silently mangles anything outside Latin-1 — a customer called Ayşe came
    // out of the spreadsheet wrong.
    downloadCSV(
        `sussex-bookings-${today()}.csv`,
        [['ID', 'Date', 'Time', 'Booked at', 'Customer Name', 'Phone', 'Barber',
          'Service', 'Status']].concat(rows.map(b => [
            b.id || '', b.date || '', b.time || '', bookedAtFull(b.bookedAt),
            b.customerName || '', b.customerPhone || '', b.barberName || '',
            b.serviceName || '', b.status || 'Confirmed'
        ])));

    showToast(`Exported ${rows.length} ${rows.length === 1 ? 'booking' : 'bookings'}`, 'success');
}

// The theme needs no JavaScript. admin.css holds the dark values on :root and
// overrides them in a prefers-color-scheme query, so the panel matches whatever
// the device is set to, with nothing to press and nothing stored.

// ---- Admin Multi-Language Engine ----
const ADMIN_I18N = {
    en: {
        bookings: "Bookings",
        week: "Week",
        services: "Services & Pricing",
        hours: "Working Hours",
        gallery: "Gallery",
        cms: "Website Text",
        barbers: "Our Barbers",
        reports: "Reports"
    },
    nl: {
        bookings: "Boekingen",
        week: "Week",
        services: "Diensten & Prijzen",
        hours: "Werktijden",
        gallery: "Galerij",
        cms: "Website Teksten",
        barbers: "Onze Kappers",
        reports: "Rapporten"
    }
};

let currentAdminLang = 'en';

/** Two languages, so the button is the other one. */
function toggleAdminLanguage() {
    setAdminLanguage(currentAdminLang === 'en' ? 'nl' : 'en');
}

function setAdminLanguage(lang) {
    if (!ADMIN_I18N[lang]) return;
    currentAdminLang = lang;
    localStorage.setItem('sussex_admin_lang', lang);

    // The button says which language you are reading, the way the site's does.
    const button = document.getElementById('adminLangBtn');
    if (button) button.textContent = lang.toUpperCase();

    const dict = ADMIN_I18N[lang];
    document.querySelectorAll('[data-admin-i18n]').forEach(el => {
        const key = el.getAttribute('data-admin-i18n');
        if (dict[key]) el.textContent = dict[key];
    });

    const pageTitle = document.getElementById('pageTitle');
    if (pageTitle && dict[currentPage]) {
        pageTitle.textContent = dict[currentPage];
    }
}

// Load the saved language on init. The theme is not restored here any more:
// it is the device's to decide, and CSS reads that without being asked.
document.addEventListener('DOMContentLoaded', () => {
    let savedLang = localStorage.getItem('sussex_admin_lang') || 'en';
    // Kurdish was removed. Anyone who had picked it still has 'ku' stored, and
    // setAdminLanguage() would refuse it and leave the panel half-set — the
    // dropdown showing English while storage said otherwise. Fall back and
    // overwrite, so this repairs itself on the next visit.
    if (!ADMIN_I18N[savedLang]) savedLang = 'en';
    setAdminLanguage(savedLang);
});

// Utilities
function escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

/** For values sitting inside a double-quoted attribute. escapeHtml() leaves
 *  quotes alone, so a note like `back 5" late` would end the attribute early. */
function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;');
}

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    // The icon is our own markup; the message is text. It carries server
    // answers and names typed into the panel, and was written in as HTML.
    toast.innerHTML = `
        <span class="toast-icon">${type === 'success' ? ICON_CHECK : type === 'error' ? ICON_CROSS : ICON_INFO}</span>
    `;
    const text = document.createElement('span');
    text.textContent = String(message == null ? '' : message);
    toast.appendChild(text);
    document.body.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(20px)';
        toast.style.transition = 'all 0.3s ease';
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}
