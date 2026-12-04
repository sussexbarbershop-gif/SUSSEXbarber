// Real PostgreSQL, separate from the fast offline suite. A fake SQL driver
// cannot prove that two writers block each other. Use a local disposable
// database only; every run owns a random schema and drops only that schema.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const {Pool, Client} = require('pg');
const url = process.env.TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('TEST_DATABASE_URL must name a disposable LOCAL PostgreSQL server');
}
const schema = 'overlap_test_' + crypto.randomBytes(6).toString('hex');
const admin = new Client({connectionString: url});
const pool = new Pool({connectionString: url, options: `-c search_path=${schema},public`, max: 8});
let arrival = null;
function sql(strings, ...values) {
  const text = typeof strings==='string' ? strings : strings.reduce((out, part, i) => out + (i ? '$' + i : '') + part, '');
  if(typeof strings==='string') values=values[0] || [];
  return {_text: text, _values: values, then(resolve, reject) {
    return (async () => {
      if (arrival && /INSERT INTO bookings/.test(text)) await arrival();
      return (await pool.query(text, values)).rows;
    })().then(resolve, reject);
  }};
}
sql.transaction = async queries => {
  // Meet before acquiring the schedule lock: pausing an insert while holding
  // that lock would prevent the other writer from ever reaching the barrier.
  if (arrival && queries.some(q=>/INSERT INTO bookings/.test(q._text))) await arrival();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = [];
    for (const query of queries) rows.push((await client.query(query._text, query._values)).rows);
    await client.query('COMMIT');
    return rows;
  } catch (err) {await client.query('ROLLBACK'); throw err;}
  finally {client.release();}
};
const load = Module._load;
Module._load = function(request, ...rest) {
  if (request === '@neondatabase/serverless') return {neon: () => sql};
  return load.call(this, request, ...rest);
};
process.env.DATABASE_URL = 'postgres://local-test-driver';
process.env.ADMIN_PASSWORD = 'local-test-password';
process.env.REPORTS_PIN = 'local-test-pin';
delete process.env.BREVO_API_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.NOTIFY_EMAIL;
const db = require('../api/_lib/db');
db.minutesSinceJobRun = async () => 0;
const mail = require('../api/_lib/mail');
let bookingLists=[], confirmationCount=0;
mail.sendCustomerBookings=async(to,list)=>{bookingLists.push({to,list});return true;};
for (const name of ['sendBookingNotice', 'sendCustomerConfirmation', 'sendCancellationNotice', 'sendCustomerCancellation']) {
  mail[name] = async () => {if(name==='sendCustomerConfirmation')confirmationCount++;return false;};
}
const api = require('../api');
const day = '2099-09-08';
async function request(method, body) {
  let answer, code = 200;
  await api({method, query: method === 'GET' ? body : {}, headers: {},
    body: method === 'POST' ? JSON.stringify(body) : undefined}, {
    status(value) {code = value; return this;}, setHeader() {}, send(value) {answer = JSON.parse(value);}
  });
  assert.equal(code, 200, JSON.stringify(answer));
  return answer;
}
const book = patch => request('POST', {action:'addBooking', date:day, time:'10:00',
  name:'Synthetic test', phone:'0612345678', service:'Short cut', barber:'Amir', ...patch});
const availability = (service, barber = 'Amir') => request('GET', {date:day, service, barber, slots:'1'});
const saveLeave = (timeOff, confirmedTimeOffBookings) => request('POST',{action:'saveCMS',password:process.env.ADMIN_PASSWORD,
  pin:process.env.REPORTS_PIN,timeOff,confirmedTimeOffBookings});
const reset = async () => {
  arrival = null;
  await pool.query('DELETE FROM time_off');
  await pool.query('TRUNCATE bookings, customers, rate_limit RESTART IDENTITY CASCADE');
  await pool.query("UPDATE services SET duration_min = CASE name_en WHEN 'Long cut' THEN 60 ELSE 30 END");
};
const insert = (client, time, duration = 30, barber = 'Amir', date = day) => client.query(
  `INSERT INTO bookings (booked_on,booked_at,duration_min,service,barber,customer_name,phone)
   VALUES ($1,$2,$3,'Synthetic',$4,'Test','0612345678') RETURNING id`, [date,time,duration,barber]);
async function check(name, run) {await reset(); await run(); console.log('PASS  ' + name);}
async function main() {
  await admin.connect();
  await admin.query('CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`);
  try {
    const schemaSql = fs.readFileSync(path.join(__dirname,'../db/schema.sql'),'utf8');
    await pool.query(schemaSql);
    // Prove that the regression actually detects loss of the database guard.
    if (process.env.OVERLAP_MUTATION === 'drop-constraint') {
      await pool.query('ALTER TABLE bookings DROP CONSTRAINT bookings_no_overlap');
    }
    await check('PostgreSQL rejects overlapping starts but permits touching endpoints', async () => {
      await insert(pool, '10:00');
      await assert.rejects(insert(pool, '10:15'), err => err.code === '23P01' && err.constraint === 'bookings_no_overlap');
      await insert(pool, '10:30');
      await insert(pool, '10:15', 30, 'Saan');
      await assert.rejects(pool.query("UPDATE bookings SET booked_at='10:10' WHERE booked_at='10:30'"), {code:'23P01'});
    });
    await pool.query("INSERT INTO barbers(name,position) VALUES ('Amir',1),('Saan',2)");
    await pool.query("INSERT INTO services(name_en,name_nl,price,duration_min,position) VALUES ('Short cut','Kort',25,30,1),('Long cut','Lang',40,60,2)");
    await pool.query("INSERT INTO settings(key,value) VALUES ('booking_open','yes'),('barber_priority','Amir,Saan')");
    await pool.query("INSERT INTO shop_hours(weekday,is_open,opens_at,closes_at) SELECT n,true,'10:00','18:00' FROM generate_series(1,7) n");
    await check('one-time Amsterdam launch is atomic, concurrent-safe and cannot reopen a manual closure',async()=>{
      const opening=require('../api/_lib/booking-opening');
      await insert(pool,'10:00');
      const before=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows;
      const value=async key=>(await pool.query('SELECT value FROM settings WHERE key=$1',[key])).rows[0]?.value;
      await pool.query('DELETE FROM settings WHERE key=$1',[opening.KEY]);
      await pool.query("UPDATE settings SET value='no' WHERE key='booking_open'");
      // Production already consumed November and December, then the shop
      // closed booking by hand. Postponing must schedule a fresh January
      // opening, without reopening now or rewriting the old markers.
      await pool.query("INSERT INTO settings(key,value) VALUES ('booking_launch_2026_11_01','completed'),('booking_launch_2026_12_01','completed') ON CONFLICT(key) DO UPDATE SET value='completed'");
      await opening.apply(sql,'2026-12-04T00:00:00Z');
      assert.equal(await value(opening.KEY),'pending');assert.equal(await value('booking_open'),'no');
      assert.equal(await value('booking_launch_2026_11_01'),'completed');
      assert.equal(await value('booking_launch_2026_12_01'),'completed');
      await opening.apply(sql,'2026-12-31T22:59:59.999Z');
      assert.equal(await value(opening.KEY),'pending');assert.equal(await value('booking_open'),'no');
      // Force the switch write to fail: its marker must roll back with it.
      await pool.query("ALTER TABLE settings ADD CONSTRAINT launch_test_refuse_open CHECK (key <> 'booking_open' OR value <> 'yes')");
      await assert.rejects(opening.apply(sql,'2026-12-31T23:00:00.000Z'),{code:'23514'});
      assert.equal(await value(opening.KEY),'pending');assert.equal(await value('booking_open'),'no');
      await pool.query('ALTER TABLE settings DROP CONSTRAINT launch_test_refuse_open');
      const replies=await Promise.all(Array.from({length:8},()=>opening.apply(sql,'2026-12-31T23:00:00.000Z')));
      assert.equal(replies.filter(rows=>rows.length).length,1);
      assert.equal(await value(opening.KEY),'completed');assert.equal(await value('booking_open'),'yes');
      assert.equal((await request('POST',{action:'saveCMS',password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN,
        settings:{booking_open:'no',[opening.KEY]:'pending'}})).status,'success');
      delete require.cache[require.resolve('../api/_lib/booking-opening')];
      await require('../api/_lib/booking-opening').apply(sql,'2030-11-01T00:00:00Z');
      assert.equal(await value(opening.KEY),'completed');assert.equal(await value('booking_open'),'no');
      // If the first ever request is after launch, it still opens exactly once.
      await pool.query('DELETE FROM settings WHERE key=$1',[opening.KEY]);
      await opening.apply(sql,'2027-01-02T00:00:00Z');
      assert.equal(await value(opening.KEY),'completed');assert.equal(await value('booking_open'),'yes');
      assert.deepEqual((await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows,before);
    });
    for (const barber of ['Amir', 'Any Available']) {
      await check('lost response retry and concurrent requests: '+barber, async()=>{
        const requestKey=crypto.randomUUID();
        confirmationCount=0;
        let count=0, release;
        const gate=new Promise(resolve=>{release=resolve;});
        arrival=async()=>{if(++count===2){arrival=null;release();} await gate;};
        const results=await Promise.all([book({barber,requestKey}),book({barber,requestKey})]);
        assert.ok(results.every(r=>r.status==='success'),JSON.stringify(results));
        assert.equal(results[0].barber,results[1].barber);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM bookings')).rows[0].n,1);
        assert.deepEqual(await book({barber,requestKey}),results[0]);
        assert.equal(confirmationCount,1,'only the inserting request sends confirmation');
        assert.equal((await book({barber,requestKey,name:'Changed person'})).status,'error');
        await pool.query("UPDATE bookings SET status='cancelled', cancelled_at=now()");
        assert.equal((await book({barber,requestKey})).status,'error');
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM bookings')).rows[0].n,1);
      });
    }
    await check('email lookup keeps shared-phone recipients separate and staff cancel uses one ID',async()=>{
      const a=(await insert(pool,'10:00',30,'Amir')).rows[0].id;
      const b=(await insert(pool,'10:00',30,'Saan')).rows[0].id;
      await pool.query('UPDATE bookings SET email=$1 WHERE id=$2',['first@example.com',a]);
      await pool.query('UPDATE bookings SET email=$1 WHERE id=$2',['second@example.com',b]);
      bookingLists=[];
      const before=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows;
      const reply=await request('POST',{action:'myBookings',sendEmail:true,identifier:'0612345678'});
      assert.equal(reply.status,'success');
      assert.equal(JSON.stringify(reply).includes('2099'),false);
      assert.deepEqual(bookingLists.map(m=>m.to).sort(),['first@example.com','second@example.com']);
      assert.ok(bookingLists.every(m=>m.list.length===1));
      assert.deepEqual((await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows,before);
      bookingLists=[];
      await request('POST',{action:'myBookings',sendEmail:true,identifier:'FIRST@EXAMPLE.COM'});
      assert.deepEqual(bookingLists.map(m=>m.to),['first@example.com']);
      await request('POST',{action:'cancelBooking',password:process.env.ADMIN_PASSWORD,id:a});
      assert.deepEqual((await pool.query('SELECT status FROM bookings ORDER BY id')).rows.map(r=>r.status),['cancelled','active']);
    });
    await check('international numbers stay distinct and legacy bookings remain unchanged',async()=>{
      const legacy=(await insert(pool,'10:00')).rows[0].id;
      await pool.query('UPDATE bookings SET email=$1 WHERE id=$2',['legacy@example.com',legacy]);
      const before=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b WHERE id=$1',[legacy])).rows;
      assert.equal((await book({time:'11:00',phone:'+31612345678',email:'nl@example.com'})).status,'success');
      assert.equal((await book({time:'12:00',phone:'+447612345678',email:'gb@example.com'})).status,'success');
      assert.equal((await book({time:'14:00',phone:'07501234567',phoneCountry:'IQ',email:'iq@example.com'})).status,'success');
      const saved=(await pool.query('SELECT phone,phone_e164,customer_id FROM bookings WHERE id<>$1 ORDER BY id',[legacy])).rows;
      assert.deepEqual(saved.map(r=>r.phone_e164),['+31612345678','+447612345678','+9647501234567']);
      assert.equal(new Set(saved.map(r=>r.customer_id)).size,3);
      const report=await require('../api/_lib/reports').readReports(sql,day,12);
      assert.equal(report.lifetime.customers,4,'legacy and full international identities remain distinct');
      for(const identifier of ['0612345678','+31612345678','0031612345678']){
        bookingLists=[];await request('POST',{action:'myBookings',identifier,sendEmail:true});
        assert.deepEqual(bookingLists.map(m=>m.to).sort(),['legacy@example.com','nl@example.com']);
      }
      await pool.query('TRUNCATE rate_limit');bookingLists=[];
      await request('POST',{action:'myBookings',identifier:'+447612345678',sendEmail:true});
      assert.deepEqual(bookingLists.map(m=>m.to),['gb@example.com']);
      assert.deepEqual((await pool.query('SELECT row_to_json(b) AS row FROM bookings b WHERE id=$1',[legacy])).rows,before);
    });
    await check('booking cap uses the complete number rather than a shared suffix',async()=>{
      for(let n=0;n<10;n++)await insert(pool,'10:00',30,'Amir',`2099-10-${String(n+1).padStart(2,'0')}`);
      assert.equal((await book({phone:'+31612345678'})).status,'error');
      assert.equal((await book({phone:'+447612345678'})).status,'success');
    });
    await check('phone schema upgrade preserves historical rows and links',async()=>{
      await insert(pool,'10:00');
      await pool.query('ALTER TABLE bookings DROP COLUMN phone_e164');
      const before=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b')).rows;
      delete require.cache[require.resolve('../api/_lib/db')];
      await require('../api/_lib/db').ensureSchema();
      const after=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b')).rows;
      assert.equal(after[0].row.phone_e164,null);delete after[0].row.phone_e164;
      assert.deepEqual(after,before);
    });
    await check('saved leave closes both pickers, named bookings and Any assignment', async () => {
      const saved=await request('POST',{action:'saveCMS',password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN,
        timeOff:[{barber:'Amir',from:day,to:day,note:'Synthetic leave'}]});
      assert.equal(saved.status,'success');
      const times=await availability('Short cut');
      assert.deepEqual(times.slots,[]);
      assert.ok(times.unavailable.includes('10:00'),'an old public tab must also see the slot blocked');
      assert.equal((await book({})).status,'error');
      assert.equal((await book({action:'addBookingByShop',password:process.env.ADMIN_PASSWORD})).status,'error');
      assert.equal((await book({barber:'Any Available'})).barber,'Any Available');
    });
    await check('a cancelled booking releases its whole interval', async () => {
      await insert(pool,'10:00',60);
      await pool.query("UPDATE bookings SET status='cancelled',cancelled_at=now()");
      await insert(pool,'10:15',45);
    });
    await check('saving leave preserves existing appointments and reports them to the owner', async () => {
      await book({});
      const before=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b')).rows;
      const leave=[{barber:'Amir',from:day,to:day}];
      const preview=await saveLeave(leave);
      assert.equal(preview.confirmationRequired,true);
      assert.equal(preview.conflicts[0].date,day);
      assert.equal(preview.conflicts[0].time,'10:00');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM time_off')).rows[0].n,0);
      await book({time:'11:00'});
      const changed=await saveLeave(leave,preview.conflicts.map(b=>b.id));
      assert.equal(changed.confirmationRequired,true,'a new booking requires another confirmation');
      assert.equal(changed.conflicts.length,2);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM time_off')).rows[0].n,0);
      const allBefore=(await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows;
      const answer=await saveLeave(leave,changed.conflicts.map(b=>b.id));
      assert.equal(answer.timeOffConflictCount,2);
      assert.deepEqual((await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows,allBefore);
      assert.equal((await book({time:'11:00'})).status,'error');
    });
    await check('invalid leave cannot silently erase the saved leave', async () => {
      await saveLeave([{barber:'Amir',from:day,to:day}]);
      const before=(await pool.query('SELECT row_to_json(t) AS row FROM time_off t')).rows;
      for(const patch of [{from:''},{from:'2099-02-30'},{to:'2099-09-07'},{barber:'Typo'}]) {
        const result=await saveLeave([{barber:'Amir',from:day,to:day,...patch}]);
        assert.equal(result.status,'error');
        assert.deepEqual((await pool.query('SELECT row_to_json(t) AS row FROM time_off t')).rows,before);
      }
    });
    await check('leave start and end are inclusive and Any needs an available person', async () => {
      await saveLeave(['Amir','Saan'].map(barber=>({barber,from:day,to:'2099-09-09'})));
      assert.equal((await book({barber:'Any Available'})).status,'error');
      assert.equal((await book({date:'2099-09-09'})).status,'error');
      assert.equal((await book({date:'2099-09-10'})).status,'success');
      await saveLeave([]);
      assert.equal((await book({})).status,'success');
    });
    for(const barber of ['Amir','Any Available']) {
      await check(`leave committed after the pre-check is respected for ${barber}`,async()=>{
        arrival=async()=>{
          arrival=null;
          assert.equal((await saveLeave([{barber:'Amir',from:day,to:day}])).status,'success');
        };
        const result=await book({barber});
        assert.equal(result.status,barber==='Amir'?'error':'success');
        if(barber!=='Amir')assert.equal(result.barber,'Any Available');
      });
    }
    await check('a booking waits for an in-flight leave save, then refuses the absent barber',async()=>{
      const editor=await pool.connect();
      let booking;
      try {
        await editor.query('BEGIN');
        await editor.query('SELECT pg_advisory_xact_lock(73021,2047)');
        await editor.query("INSERT INTO time_off(barber_id,starts_on,ends_on) SELECT id,$1,$1 FROM barbers WHERE name='Amir'",[day]);
        booking=book({});
        let waiting=false;
        for(let n=0;n<200;n++){
          const locks=(await pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=2047 AND NOT granted")).rows;
          if(locks.length){waiting=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(waiting,true);
        await editor.query('COMMIT');
        assert.equal((await booking).status,'error');
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM bookings')).rows[0].n,0);
      } finally {await editor.query('ROLLBACK');editor.release();if(booking)await booking;}
    });
    await check('database exclusion also covers an interval across midnight', async () => {
      await insert(pool,'23:45',30);
      await assert.rejects(insert(pool,'00:00',30,'Amir','2099-09-09'),{code:'23P01'});
      await insert(pool,'00:15',30,'Amir','2099-09-09');
    });
    await check('both public and shop bookings refuse off-grid overlaps', async () => {
      assert.equal((await book({})).status,'success');
      assert.equal((await book({time:'10:15'})).status,'error');
      assert.equal((await book({action:'addBookingByShop',password:process.env.ADMIN_PASSWORD,time:'10:15'})).status,'error');
      assert.equal((await book({time:'10:30'})).status,'success');
    });
    await check('longer duration is trusted from the service and saved with the booking', async () => {
      const answer = await book({service:'Long cut',duration:1});
      assert.equal(answer.duration,60);
      assert.equal((await pool.query('SELECT duration_min FROM bookings')).rows[0].duration_min,60);
      assert.equal((await book({time:'10:45'})).status,'error');
      assert.equal((await book({time:'11:00'})).status,'success');
    });
    await check('availability uses both the held and the requested duration', async () => {
      await book({time:'11:00'});
      const short = await availability('Short cut');
      const long = await availability('Long cut');
      assert.equal(short.unavailable.includes('10:30'),false);
      assert.equal(long.unavailable.includes('10:30'),true);
      assert.equal(long.slots.includes('17:30'),false);
      assert.equal((await availability('Long cut','Saan')).unavailable.includes('10:30'),false);
      assert.equal((await request('GET',{date:day,barber:'Amir',service:'Long cut'})).includes('10:30'),true);
    });
    await check('an off-grid old booking blocks the neighbouring chips', async () => {
      await insert(pool,'10:15',30);
      const result = await availability('Short cut');
      assert.equal(result.unavailable.includes('10:00'),true);
      assert.equal(result.unavailable.includes('10:30'),true);
      assert.equal(result.unavailable.includes('11:00'),false);
    });
    await check('saving service duration in the owner panel changes only future bookings', async () => {
      await book({});
      await request('POST',{action:'saveCMS',password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN,
        services:[{nameEN:'Short cut',nameNL:'Kort',price:25,duration:60},{nameEN:'Long cut',nameNL:'Lang',price:40,duration:60}]});
      assert.equal((await pool.query('SELECT duration_min FROM bookings')).rows[0].duration_min,30);
      assert.equal((await book({time:'10:30'})).duration,60);
      assert.equal((await book({time:'11:00'})).status,'error');
      assert.equal((await availability('Short cut')).slots.includes('17:30'),false);
    });
    await check('two writers cannot both reserve overlapping intervals', async () => {
      const first = await pool.connect(), second = await pool.connect();
      try {
        await first.query('BEGIN');
        await insert(first,'10:00',60);
        const pid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const other = insert(second,'10:30').then(()=>null,err=>err);
        let waiting = false;
        for(let n=0;n<100;n++) {
          const row=(await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[pid])).rows[0];
          if(row.wait_event_type==='Lock'){waiting=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(waiting,true,'the other writer must wait for the first transaction');
        await first.query('COMMIT');
        assert.equal((await other).code,'23P01');
      } finally {await first.query('ROLLBACK'); first.release(); second.release();}
    });
    for (const barber of ['Amir','Any Available']) {
      await check(`simultaneous API requests handle the race for ${barber}`, async () => {
        let arrivals=0, release;
        const barrier=new Promise(resolve=>{release=resolve;});
        arrival=async()=>{if(++arrivals===2){arrival=null;release();} await barrier;};
        const results=await Promise.all([
          book({time:'10:00',barber,phone:'0611111111'}),
          book({time:'10:15',barber,phone:'0622222222'})
        ]);
        assert.equal(results.filter(r=>r.status==='success').length,barber==='Amir'?1:2);
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM bookings WHERE status='active'")).rows[0].n,barber==='Amir'?1:2);
      });
    }
    await check('Any preference survives assignment and a named request moves only the flexible chair',async()=>{
      const first=await book({barber:'Any Available',requestKey:crypto.randomUUID()});
      assert.equal(first.barber,'Any Available');
      const before=(await pool.query('SELECT * FROM bookings')).rows[0];
      assert.equal(before.flexible,true);assert.equal(before.barber,'Amir');
      assert.equal((await availability('Short cut','Amir')).unavailable.includes('10:00'),false);
      assert.equal((await book({barber:'Amir',phone:'0622222222'})).status,'success');
      const after=(await pool.query('SELECT * FROM bookings WHERE id=$1',[before.id])).rows[0];
      assert.equal(after.barber,'Saan');after.barber=before.barber;assert.deepEqual(after,before);
      const full=(await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows;
      assert.equal((await book({barber:'Saan',phone:'0633333333'})).status,'error');
      assert.deepEqual((await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows,full);
    });
    await check('lunch blocks flexible reassignment for the whole service',async()=>{
      await book({barber:'Any Available',service:'Long cut'});
      await pool.query("INSERT INTO barber_hours(barber_id,weekday,working,starts_at,ends_at,break_start,break_end) SELECT id,2,true,'10:00','18:00','10:30','11:00' FROM barbers WHERE name='Saan'");
      try {
        assert.equal((await availability('Short cut','Amir')).unavailable.includes('10:00'),true);
        assert.equal((await book({barber:'Amir'})).status,'error');
        assert.equal((await pool.query('SELECT barber FROM bookings')).rows[0].barber,'Amir');
      } finally {await pool.query('DELETE FROM barber_hours');}
    });
    await check('concurrent named requests cannot steal the same flexible capacity',async()=>{
      await book({barber:'Any Available'});
      const replies=await Promise.all([book({phone:'0622222222'}),book({phone:'0633333333'})]);
      assert.equal(replies.filter(r=>r.status==='success').length,1,JSON.stringify(replies));
      const saved=(await pool.query('SELECT barber,flexible FROM bookings ORDER BY id')).rows;
      assert.deepEqual(saved,[{barber:'Saan',flexible:true},{barber:'Amir',flexible:false}]);
    });
    await check('chair swaps keep the exclusion active and forced failures roll everything back',async()=>{
      await book({barber:'Any Available'});await book({barber:'Any Available',phone:'0622222222'});
      const f=require('../api/_lib/flexible-bookings');
      let snap=await f.snapshot(sql,day);
      const [a,b]=snap.rows.sort((a,b)=>a.id-b.id);
      const proposal={barber:'Amir',moves:[{id:a.id,from:'Amir',to:'Saan'},{id:b.id,from:'Saan',to:'Amir'}]};
      const before=(await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows;
      await assert.rejects(f.commit(sql,snap,proposal,()=>sql`SELECT 1/0`),{code:'22012'});
      assert.deepEqual((await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows,before);
      await f.commit(sql,snap,proposal,()=>sql`SELECT 1 AS done`);
      assert.deepEqual((await pool.query('SELECT barber FROM bookings ORDER BY id')).rows.map(r=>r.barber),['Saan','Amir']);
      await assert.rejects(insert(pool,'10:15',30,'Amir'),{code:'23P01'});
      snap=await f.snapshot(sql,day);
      await pool.query("UPDATE bookings SET status='cancelled',cancelled_at=now() WHERE id=$1",[a.id]);
      await assert.rejects(f.commit(sql,snap,proposal,()=>sql`SELECT 1`),{code:'22012'});
      assert.equal((await pool.query('SELECT status FROM bookings WHERE id=$1',[a.id])).rows[0].status,'cancelled');
      snap=await f.snapshot(sql,day);
      await pool.query("UPDATE settings SET value='Saan,Amir' WHERE key='barber_priority'");
      await assert.rejects(f.commit(sql,snap,{barber:'Saan',moves:[]},()=>sql`SELECT 1`),{code:'22012'});
      await pool.query("UPDATE settings SET value='Amir,Saan' WHERE key='barber_priority'");
    });
    await check('flexible retries and customer lookup retain preference after a move',async()=>{
      const requestKey=crypto.randomUUID();
      await book({barber:'Any Available',requestKey,email:'synthetic@example.com'});
      await book({barber:'Amir',phone:'0622222222'});
      const before=(await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows;
      const again=await book({barber:'Any Available',requestKey,email:'synthetic@example.com'});
      assert.equal(again.barber,'Any Available');assert.equal(again.status,'success');
      assert.deepEqual((await pool.query('SELECT row_to_json(b) row FROM bookings b ORDER BY id')).rows,before);
      bookingLists=[];
      await request('POST',{action:'myBookings',sendEmail:true,identifier:'synthetic@example.com'});
      assert.equal(bookingLists[0].list[0].flexible,true);
      const token=bookingLists[0].list[0].cancelToken;
      const lookup=await request('POST',{action:'lookupCancel',token});
      assert.equal(lookup.booking.barber,'Any Available');
    });
    await check('owner edit preserves preference for contact changes and can explicitly fix a chair',async()=>{
      await book({barber:'Any Available'});
      const id=(await pool.query('SELECT id FROM bookings')).rows[0].id;
      const owner={password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN,id};
      let original=(await request('POST',{action:'getBookingForEdit',...owner})).booking;
      assert.equal(original.barber,'Any Available');
      assert.equal((await request('POST',{action:'updateBooking',...original,...owner,name:'Corrected'})).status,'success');
      assert.equal((await pool.query('SELECT flexible FROM bookings')).rows[0].flexible,true);
      original=(await request('POST',{action:'getBookingForEdit',...owner})).booking;
      const result=await request('POST',{action:'updateBooking',...original,...owner,barber:'Saan'});
      assert.equal(result.status,'success',JSON.stringify(result));
      assert.deepEqual((await pool.query('SELECT flexible,barber FROM bookings')).rows[0],{flexible:false,barber:'Saan'});
    });
    await check('concurrent duplicate retries with existing flexible capacity insert and email only once',async()=>{
      await book({barber:'Any Available'});
      const requestKey=crypto.randomUUID();confirmationCount=0;
      let count=0,release;
      const barrier=new Promise(resolve=>{release=resolve;});
      arrival=async()=>{if(++count===2){arrival=null;release();}await barrier;};
      const results=await Promise.all([1,2].map(()=>book({barber:'Any Available',requestKey,phone:'0622222222'})));
      assert.ok(results.every(r=>r.status==='success'),JSON.stringify(results));
      assert.ok(results.every(r=>r.barber==='Any Available'));
      assert.equal(confirmationCount,1);
      assert.deepEqual((await pool.query('SELECT barber,flexible FROM bookings ORDER BY id')).rows,
        [{barber:'Amir',flexible:true},{barber:'Saan',flexible:true}]);
    });
    await check('real API follows a three-chair transitive chain without altering booking details',async()=>{
      await pool.query("INSERT INTO barbers(name,position) VALUES('Chain',3)");
      await pool.query("INSERT INTO barber_hours(barber_id,weekday,working,starts_at,ends_at) SELECT id,2,true,'10:30','18:00' FROM barbers WHERE name='Chain'");
      try {
        assert.equal((await book({barber:'Any Available',service:'Long cut'})).status,'success');
        assert.equal((await book({barber:'Any Available',service:'Long cut',time:'10:30',phone:'0622222222'})).status,'success');
        await insert(pool,'11:00',30,'Amir');
        const before=(await pool.query('SELECT * FROM bookings ORDER BY id')).rows;
        assert.deepEqual(before.map(r=>r.barber),['Amir','Saan','Amir']);
        assert.equal((await availability('Short cut','Amir')).unavailable.includes('10:00'),false);
        const answer=await book({barber:'Amir',phone:'0633333333'});
        assert.equal(answer.status,'success',JSON.stringify(answer));
        const after=(await pool.query('SELECT * FROM bookings ORDER BY id')).rows;
        assert.deepEqual(after.map(r=>r.barber),['Saan','Chain','Amir','Amir']);
        after.slice(0,3).forEach((r,i)=>{r.barber=before[i].barber;assert.deepEqual(r,before[i]);});
      } finally {await pool.query("DELETE FROM barbers WHERE name='Chain'");}
    });
    await check('owner reschedule atomically releases its chair for the displaced flexible booking',async()=>{
      await book({barber:'Amir'});
      await book({barber:'Any Available',phone:'0622222222'});
      const saved=(await pool.query('SELECT * FROM bookings ORDER BY id')).rows;
      const owner={password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN,id:saved[0].id};
      const original=(await request('POST',{action:'getBookingForEdit',...owner})).booking;
      const result=await request('POST',{action:'updateBooking',...original,...owner,barber:'Saan'});
      assert.equal(result.status,'success',JSON.stringify(result));
      assert.deepEqual((await pool.query('SELECT id,barber,flexible FROM bookings ORDER BY id')).rows,
        [{id:saved[0].id,barber:'Saan',flexible:false},{id:saved[1].id,barber:'Amir',flexible:true}]);
      // The first editor's version must now be stale, including after a chair move.
      assert.equal((await request('POST',{action:'updateBooking',...original,...owner,name:'Stale'})).status,'error');
    });
    await check('database clock refuses moving an already-started flexible appointment',async()=>{
      await book({barber:'Any Available'});
      await pool.query("UPDATE bookings SET booked_on='2020-01-07'");
      const f=require('../api/_lib/flexible-bookings');
      const snap=await f.snapshot(sql,'2020-01-07');
      const before=(await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows;
      await assert.rejects(f.commit(sql,snap,{barber:'Amir',moves:[{id:snap.rows[0].id,from:'Amir',to:'Saan'}]},()=>sql`SELECT 1`),{code:'22012'});
      assert.deepEqual((await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows,before);
    });
    await check('preference migration preserves every historical field and defaults to fixed',async()=>{
      await insert(pool,'10:00');
      await pool.query('ALTER TABLE bookings DROP COLUMN flexible');
      const before=(await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows;
      delete require.cache[require.resolve('../api/_lib/db')];
      await require('../api/_lib/db').ensureSchema();
      const after=(await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows;
      assert.equal(after[0].row.flexible,false);delete after[0].row.flexible;
      assert.deepEqual(after,before);
    });
    await check('dated shifts save once, respect breaks, preserve bookings and survive protected CMS saves',async()=>{
      await pool.query("INSERT INTO barber_hours(barber_id,weekday,working) SELECT id,2,false FROM barbers WHERE name='Amir'");
      const owner={password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN};
      const config=()=>request('GET',{action:'getConfig'});
      const shift={date:day,from:'10:00',to:'16:00',breakFrom:'13:30',breakTo:'14:00'};
      try {
        const revision=(await config()).specialHoursRevision;
        let reply=await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision,shifts:[shift]});
        assert.equal(reply.status,'success',JSON.stringify(reply));
        assert.equal((await availability('Short cut')).slots.includes('10:00'),true);
        assert.equal((await availability('Short cut')).slots.includes('13:30'),false);
        assert.equal((await availability('Long cut')).slots.includes('13:00'),false);
        assert.deepEqual((await request('GET',{date:'2099-09-15',barber:'Amir',slots:'1'})).slots,[]);
        assert.equal((await book({barber:'Any Available'})).status,'success');
        const before=(await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows;
        assert.equal(before[0].row.barber,'Amir');
        assert.equal((await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision,shifts:[]})).status,'error');
        await request('POST',{action:'saveCMS',...owner,settings:{barber_special_hours:'[]'}});
        assert.equal((await config()).specialHours.length,1);
        const latest=(await config()).specialHoursRevision;
        reply=await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision:latest,shifts:[]});
        assert.equal(reply.confirmationRequired,true);assert.equal((await config()).specialHours.length,1);
        reply=await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision:latest,shifts:[],confirmedBookings:reply.conflicts.map(b=>b.id)});
        assert.equal(reply.status,'success');assert.equal((await config()).specialHours.length,0);
        assert.deepEqual((await pool.query('SELECT row_to_json(b) row FROM bookings b')).rows,before);
      } finally {await pool.query("DELETE FROM settings WHERE key='barber_special_hours'");await pool.query('DELETE FROM barber_hours');}
    });
    await check('dated shift removal between precheck and insert prevents a stale booking',async()=>{
      await pool.query("INSERT INTO barber_hours(barber_id,weekday,working) SELECT id,2,false FROM barbers WHERE name='Amir'");
      const owner={password:process.env.ADMIN_PASSWORD,pin:process.env.REPORTS_PIN};
      const config=()=>request('GET',{action:'getConfig'});
      try {
        const revision=(await config()).specialHoursRevision;
        assert.equal((await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision,shifts:[{date:day,from:'10:00',to:'16:00'}]})).status,'success');
        arrival=async()=>{
          arrival=null;
          const result=await request('POST',{action:'saveSpecialHours',...owner,barber:'Amir',revision:(await config()).specialHoursRevision,shifts:[]});
          assert.equal(result.status,'success');
        };
        assert.equal((await book({barber:'Amir'})).status,'error');
        assert.equal((await pool.query('SELECT count(*)::int n FROM bookings')).rows[0].n,0);
      } finally {arrival=null;await pool.query("DELETE FROM settings WHERE key='barber_special_hours'");await pool.query('DELETE FROM barber_hours');}
    });
    await check('fresh schema and automatic upgrade enforce the same constraint', async () => {
      await insert(pool,'10:00');
      await pool.query('ALTER TABLE bookings DROP CONSTRAINT bookings_no_overlap');
      await pool.query('ALTER TABLE bookings DROP COLUMN duration_min');
      delete require.cache[require.resolve('../api/_lib/db')];
      const upgrade=require('../api/_lib/db');
      await Promise.all([upgrade.ensureBookingProtection(),upgrade.ensureBookingProtection()]);
      assert.equal((await pool.query('SELECT duration_min FROM bookings')).rows[0].duration_min,30);
      await assert.rejects(insert(pool,'10:15'),{code:'23P01'});
      await pool.query(schemaSql);
    });
    await check('an unsafe upgrade rolls back without moving or deleting old bookings', async () => {
      await pool.query('ALTER TABLE bookings DROP CONSTRAINT bookings_no_overlap');
      await insert(pool,'10:00');
      await insert(pool,'10:15');
      await pool.query('ALTER TABLE bookings DROP COLUMN duration_min');
      const before = (await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows;
      delete require.cache[require.resolve('../api/_lib/db')];
      await assert.rejects(require('../api/_lib/db').ensureBookingProtection(),{code:'23P01'});
      assert.deepEqual((await pool.query('SELECT row_to_json(b) AS row FROM bookings b ORDER BY id')).rows,before);
    });
    console.log('All PostgreSQL overlap checks passed. No live database was used.');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
main().catch(err=>{console.error(err); process.exitCode=1;});
