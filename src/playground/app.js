// Plays every part of an order against the real API. Reload the page after editing: there's no build step.

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every city gets its own random spot, because dispatch offers orders to riders within 8 km, and riders
// stay online for 60 seconds after their page closes. On one shared spot, orders would go to the riders of
// an older city, who never answer. The area is far from Bengaluru, where the judges' simulator may run.
const newSpot = () => ({ lat: 15 + Math.random() * 10, lng: 74 + Math.random() * 8 });
const M_PER_DEG = 111_320;
const lngScale = (spot) => Math.cos((spot.lat * Math.PI) / 180);
const toMap = ({ lat, lng }) => ({ x: (lng - centre.lng) * M_PER_DEG * lngScale(centre), y: (centre.lat - lat) * M_PER_DEG });
const toPlace = ({ x, y }, spot = centre) => ({ lat: spot.lat - y / M_PER_DEG, lng: spot.lng + x / (M_PER_DEG * lngScale(spot)) });
const metres = (a, b) => Math.hypot(toMap(a).x - toMap(b).x, toMap(a).y - toMap(b).y);

const METRES_PER_TICK = 110; // a tick is a second: about 15 times faster than a scooter in traffic
const PING_EVERY_MS = 10_000; // when standing still. Riders count as offline after 60 seconds

// ---------- state ----------

const saved = JSON.parse(localStorage.getItem('tomato-playground') ?? '{}');
let city = saved.city ?? null; // { customer, restaurants, riders }, each with id, name and token
let centre = saved.centre ?? { lat: 15.335, lng: 76.46 }; // the middle of the map. Older saved cities are all here
let secret = 'whsec_aiopen_r2_test'; // the public test value. Another one is forgotten when the page closes
let selected = saved.selected ?? null; // the order on the ticket
const FIRST_DROP = { x: 900, y: 900 };
let drop = saved.drop ?? toPlace(FIRST_DROP); // where the next order goes
let orders = [];
let live = null; // the newest event from the tracking stream of the selected order
let chosenRider = null; // a click on the map moves this rider
let offers = []; // { offer_id, order_id, rider, since }
let admin = null; // token. Kept in memory only
let blocked = false; // the server refuses our logins

const save = () => localStorage.setItem('tomato-playground', JSON.stringify({ city, centre, selected, drop }));
const isOver = (order) => order.status === 'DELIVERED' || order.status === 'CANCELLED';
const short = (id) => id.slice(0, 4);
const restaurantOf = (order) => city.restaurants.find((r) => r.id === order.restaurant_id);
const riderOf = (order) => city.riders.find((r) => r.id === order.rider_id);
const autopilot = () => $('autopilot').checked;

// ---------- building the page ----------

// Text always goes in as text, never as HTML.
function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
function svg(tag, attributes = {}, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  el.append(...children);
  return el;
}

// Rebuilds a part only if what it shows has changed, so a button never disappears under a click.
const shown = new Map();
function render(id, data, build) {
  const key = JSON.stringify(data);
  if (shown.get(id) === key) return;
  shown.set(id, key);
  $(id).replaceChildren(...[build()].flat().filter(Boolean));
}

function notify(message, good = false) {
  $('notice').hidden = !message;
  $('notice').textContent = message ?? '';
  $('notice').className = good ? 'good' : '';
}

// ---------- talking to the API ----------

async function call(who, method, path, { token, body, raw, headers, quiet = false } = {}) {
  const start = performance.now();
  const sent = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  let status = 0;
  let reply = null;
  try {
    const res = await fetch(path, {
      method,
      body: sent,
      headers: { ...(sent && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
    });
    status = res.status;
    const text = await res.text();
    reply = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text || null;
  } catch (err) {
    reply = { error: { message: `No answer from the server (${err.message})` } };
  }
  const ok = status >= 200 && status < 300;
  if (!quiet || !ok) log({ who, method, path, status, ms: Math.round(performance.now() - start), sent, reply });
  if (status === 401 && token && token !== admin && !blocked) {
    blocked = true;
    notify("The server no longer accepts this city's logins: they last 24 hours. Start a new city in Settings.");
  }
  return { ok, status, body: reply, error: ok ? null : (reply?.error?.message ?? `The server answered ${status}`) };
}

function log({ who, method, path, status, ms, sent, reply }) {
  const hidePassword = (text) => text?.replace(/("password":)"[^"]*"/, '$1"…"');
  const parts = [sent && `Sent\n${hidePassword(sent)}`, `Came back\n${JSON.stringify(reply, null, 2)?.replace(/("token": )"[^"]*"/g, '$1"…"')}`];
  $('log').prepend(
    h('details', {},
      h('summary', {},
        h('span', { textContent: who }),
        h('span', { textContent: `${method} ${path}`, title: path }),
        // Events of the live stream aren't requests, so they have no status or time.
        h('span', { textContent: status ?? '', className: status === undefined || (status >= 200 && status < 300) ? '' : 'bad' }),
        h('span', { textContent: ms === undefined ? '' : `${ms} ms` })),
      h('pre', { textContent: parts.filter(Boolean).join('\n\n') })),
  );
  while ($('log').children.length > 150) $('log').lastChild.remove();
}

/** Runs something a person clicked: shows what went wrong, then the newest state. */
async function act(button, work) {
  button.disabled = true;
  notify(null);
  try {
    const result = await work();
    if (result?.error) notify(result.error);
    await loadOrders();
  } finally {
    button.disabled = false;
  }
}

// ---------- the test city ----------

async function createCity() {
  const run = crypto.randomUUID().slice(0, 8);
  const spot = newSpot();
  const register = async (role, name, extra = {}) => {
    const body = { role, name, email: `${name.toLowerCase().replaceAll(' ', '.')}.${run}@example.com`, password: crypto.randomUUID(), ...extra };
    const res = await call(name, 'POST', '/api/auth/register', { body });
    if (!res.ok) throw new Error(res.error);
    return { id: res.body.user.id, name, token: res.body.token };
  };
  const restaurant = async (name, place, prep_minutes, dishes) => {
    const position = toPlace(place, spot);
    const made = { ...(await register('restaurant', name, { ...position, prep_minutes })), ...position, prep_minutes };
    const menu = [];
    for (const [dish, price] of dishes) {
      const res = await call(name, 'POST', `/api/restaurants/${made.id}/menu`, { token: made.token, body: { name: dish, price } });
      if (!res.ok) throw new Error(res.error);
      menu.push({ id: res.body.id, name: dish, price });
    }
    return { ...made, menu };
  };
  const rider = async (name, place) => ({ ...(await register('rider', name)), ...toPlace(place, spot), online: true });

  const [customer, ...rest] = await Promise.all([
    register('customer', 'Asha'),
    // One minute to cook means its orders are soon late, to try "Why is it late?"
    restaurant('Udupi Corner', { x: -1500, y: 500 }, 1, [['Masala dosa', 120], ['Filter coffee', 40]]),
    restaurant('Biryani House', { x: 1300, y: -700 }, 12, [['Chicken biryani', 260], ['Raita', 50]]),
    rider('Ravi', { x: -2300, y: -600 }),
    rider('Meena', { x: -200, y: 200 }),
    rider('Farah', { x: 2300, y: 500 }),
  ]);
  city = { customer, restaurants: rest.slice(0, 2), riders: rest.slice(2) };
  centre = spot;
  drop = toPlace(FIRST_DROP);
  [orders, offers, selected, chosenRider, live, blocked] = [[], [], null, null, null, false];
  stream?.abort();
  save();
}

async function startCity(button) {
  button.disabled = true;
  notify('Creating the city…', true);
  try {
    await createCity();
    notify(null);
    $('new-city').closest('details').open = false;
    showCity();
  } catch (err) {
    notify(`The city could not be created: ${err.message}`);
  } finally {
    button.disabled = false;
  }
}

function showCity() {
  $('welcome').hidden = Boolean(city);
  document.querySelector('main').hidden = !city;
  if (!city) return;
  $('restaurant').replaceChildren(...city.restaurants.map((r) => h('option', { value: r.id, textContent: `${r.name} (cooks in ${r.prep_minutes} min)` })));
  showMenu();
  markers.forEach((m) => m.remove());
  markers.clear();
  draw();
  if (selected) follow(selected);
}

function showMenu() {
  const { menu } = city.restaurants.find((r) => r.id === $('restaurant').value);
  $('dishes').replaceChildren(
    h('legend', { textContent: 'Dishes' }),
    ...menu.map((dish, i) =>
      h('label', { className: 'dish' }, dish.name, h('span', { textContent: `₹${dish.price}` }),
        h('input', { type: 'number', name: dish.id, min: 0, max: 50, value: i === 0 ? 1 : 0 }))),
  );
}

// ---------- orders ----------

async function loadOrders() {
  const res = await call('Asha', 'GET', '/api/orders', { token: city.customer.token, quiet: true });
  if (res.ok) orders = res.body.orders;
  draw();
}

const setStatus = (actor, order, status) =>
  call(actor.name, 'POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });

async function placeOrder(copies) {
  const items = [...$('dishes').querySelectorAll('input')]
    .map((input) => ({ menu_item_id: input.name, qty: Number(input.value) }))
    .filter((item) => item.qty > 0);
  if (!items.length) return { error: 'Choose at least one dish.' };
  const key = crypto.randomUUID();
  const send = () =>
    call('Asha', 'POST', '/api/orders', {
      token: city.customer.token,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: $('restaurant').value, items, drop },
    });
  const results = await Promise.all(Array.from({ length: copies }, send));
  const failed = results.find((r) => !r.ok);
  if (failed) return failed;
  const ids = new Set(results.map((r) => r.body.id));
  if (copies > 1) {
    notify(ids.size === 1 ? `Both requests got the same order back: ${short([...ids][0])}.` : 'This made two orders. That is a bug.', ids.size === 1);
  }
  select(results[0].body.id);
}

/** What the payment provider does: a signed message to the webhook. */
async function pay(order) {
  const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const bytes = (text) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(`${t}.${raw}`)));
  const v1 = [...signature].map((b) => b.toString(16).padStart(2, '0')).join('');
  const res = await call('Payments', 'POST', '/api/payments/webhook', { raw, headers: { 'X-Signature': `t=${t},v1=${v1}` } });
  if (res.status === 401) return { error: 'The webhook secret is wrong. Copy WEBHOOK_SECRET from the server into Settings.' };
  if (res.ok && res.body.result === 'duplicate') notify('The server had already seen this payment, so nothing changed.', true);
  return res;
}

function select(id) {
  if (id !== selected) $('answer').hidden = true;
  selected = id;
  live = null;
  save();
  draw();
  follow(id);
}

// ---------- live tracking ----------

let stream;

/** Reads the event stream with fetch, because the browser's EventSource can't send a token. */
async function follow(id) {
  stream?.abort();
  const mine = (stream = new AbortController());
  while (!mine.signal.aborted) {
    if (document.hidden) return; // starts again when someone looks (see visibilitychange)
    let waitMs = 1_000;
    try {
      const res = await fetch(`/api/orders/${id}/track`, { headers: { authorization: `Bearer ${city.customer.token}` }, signal: mine.signal });
      if (res.status === 429 || res.status >= 500) { // busy, or the database is waking up
        await sleep(1_000 * Number(res.headers.get('retry-after') ?? 3));
        continue;
      }
      if (res.status !== 200) return; // over, or not ours
      let text = '';
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const messages = (text + chunk).split('\n\n');
        text = messages.pop();
        for (const message of messages) {
          const lines = message.split('\n');
          const data = lines.find((line) => line.startsWith('data: '));
          waitMs = Number(lines.find((line) => line.startsWith('retry: '))?.slice(7) ?? waitMs);
          if (!data || mine.signal.aborted) continue;
          const before = live?.status;
          live = JSON.parse(data.slice(6));
          if (live.type !== 'location') log({ who: 'Live stream', method: live.type, path: `order ${short(id)}: ${live.status}`, reply: live });
          if (live.status !== before || live.type === 'assigned') await loadOrders();
          draw();
        }
      }
      if (live && isOver(live)) return;
    } catch {
      // Offline, or we chose another order: the loop condition decides.
    }
    await sleep(waitMs);
  }
}

// An open stream keeps the free database awake, so a forgotten tab closes it.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stream?.abort();
  else if (city && selected) follow(selected);
});

// ---------- riders ----------

async function ping(rider) {
  rider.pinged = Date.now();
  await call(rider.name, 'POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: rider.lat, lng: rider.lng }, quiet: true });
}

const jobOf = (rider) =>
  orders.find((o) => o.rider_id === rider.id && o.status === 'PICKED_UP') ??
  orders.find((o) => o.rider_id === rider.id && o.status === 'READY');
const nextStop = (order) => (order.status === 'READY' ? restaurantOf(order) : order.drop);

function stepTowards(rider, goal) {
  const [from, to, left] = [toMap(rider), toMap(goal), metres(rider, goal)];
  const part = left <= METRES_PER_TICK ? 1 : METRES_PER_TICK / left;
  Object.assign(rider, toPlace({ x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }));
}

async function moveRider(rider) {
  if (!rider.online) return;
  const job = jobOf(rider);
  const goal = job && (autopilot() || rider.driving) ? nextStop(job) : null;
  if (goal && metres(rider, goal) > 1) {
    stepTowards(rider, goal);
    await ping(rider);
  } else if (goal) {
    rider.driving = false;
    if (autopilot()) await setStatus(rider, job, job.status === 'READY' ? 'PICKED_UP' : 'DELIVERED').then(loadOrders);
  } else if (Date.now() - (rider.pinged ?? 0) > PING_EVERY_MS) {
    await ping(rider);
  }
}

const accept = (offer) =>
  call(offer.rider.name, 'POST', `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, { token: offer.rider.token });

const decline = (offer) =>
  call(offer.rider.name, 'POST', `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/decline`, { token: offer.rider.token });
const giveBack = (rider, order) =>
  call(rider.name, 'POST', `/api/orders/${order.id}/unassign`, { token: rider.token, body: { reason: 'Flat tyre' } });
const report = (order) =>
  call('Asha', 'POST', `/api/orders/${order.id}/report`, { token: city.customer.token, body: { message: 'Something is wrong with this order' } })
    .then((res) => (res.ok && setTimeout(() => notify('Reported. Admins see it under Operations.', true)), res));

async function loadOffers() {
  const waiting = orders.some((o) => o.status === 'READY' && !o.rider_id);
  const lists = await Promise.all(
    (waiting ? city.riders.filter((r) => r.online) : []).map(async (rider) => {
      const res = await call(rider.name, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token, quiet: true });
      return res.ok ? res.body.offers.map((offer) => ({ ...offer, rider })) : [];
    }),
  );
  offers = lists.flat();
}

// ---------- once a second ----------

let ticks = 0;
const MOST_PLAYED = 10; // then Autopilot stops, so that a forgotten tab doesn't fill the free database
let played = 0;
let quietTicks = 0;

/** Autopilot also plays the customer and the bank: it pays what isn't paid, and orders again when all is delivered. */
async function playCustomer() {
  const stopWith = (message, good = false) => (($('autopilot').checked = false), notify(message, good));
  for (const order of orders.filter((o) => o.status === 'PLACED')) {
    const res = await pay(order);
    if (res.error) return stopWith(res.error);
  }
  quietTicks = orders.some((o) => !isOver(o)) ? 0 : quietTicks + 1;
  if (!quietTicks || (played && quietTicks < 4)) return; // a moment to see that it arrived
  if (played++ >= MOST_PLAYED) return stopWith(`Autopilot played ${MOST_PLAYED} orders and stopped. Switch it on again for more.`, true);
  $('restaurant').value = city.restaurants[Math.floor(Math.random() * city.restaurants.length)].id;
  showMenu();
  drop = toPlace({ x: Math.random() * 4000 - 2000, y: Math.random() * 2400 - 1200 });
  const res = await placeOrder(1);
  if (res?.error) return stopWith(res.error);
  await loadOrders();
}

async function tick() {
  // Stops while the tab is hidden, to spare the free database and Redis plans.
  if (!city || blocked || document.hidden) return;
  if (ticks++ % 3 === 0 && orders.some((o) => !isOver(o))) await loadOrders();
  await loadOffers();
  if (autopilot()) {
    await playCustomer();
    const cooked = orders.filter((o) => o.status === 'ACCEPTED' && restaurantOf(o) && Date.now() - Date.parse(o.accepted_at) > 4_000);
    await Promise.all([...cooked.map((o) => setStatus(restaurantOf(o), o, 'READY')), ...offers.map(accept)]);
    if (cooked.length || offers.length) await loadOrders();
  }
  await Promise.all(city.riders.map(moveRider));
  if (admin && ticks % 10 === 1) await loadOps();
  save();
  draw();
}

async function loop() {
  for (;;) {
    const start = Date.now();
    await tick().catch((err) => notify(`The page hit a problem: ${err.message}`));
    await sleep(Math.max(100, 1_000 - (Date.now() - start)));
  }
}

async function checkHealth() {
  const res = await call('Server', 'GET', '/health', { quiet: true });
  const stalled = res.ok && res.body.dispatch !== 'ok';
  $('health').textContent = stalled ? 'The API is up, but nobody looks for riders' : res.ok ? 'API, Postgres and Redis are up' : res.status ? `Postgres: ${res.body?.postgres}. Redis: ${res.body?.redis}` : 'The server does not answer';
  $('health').className = res.ok && !stalled ? '' : 'bad';
}

// ---------- drawing ----------

const markers = new Map();

function marker(id, className, shape, name, place, labelY = -150) {
  if (!markers.has(id)) {
    const made = svg('g', {}, shape(), svg('text', { y: labelY }));
    made.lastChild.textContent = name;
    $('map').append(made);
    markers.set(id, made);
  }
  const el = markers.get(id);
  const { x, y } = toMap(place);
  el.setAttribute('class', `marker ${className}`);
  el.style.transform = `translate(${x}px, ${y}px)`;
}

function drawMap(order) {
  const seen = new Set();
  const put = (id, ...rest) => (seen.add(id), marker(id, ...rest));
  for (const r of city.restaurants) put(r.id, 'restaurant', () => svg('rect', { x: -95, y: -95, width: 190, height: 190, rx: 20 }), r.name, r);
  const house = () => svg('path', { d: 'M0-120 120-10H80V100H-80V-10H-120Z' });
  // Labelled below, so a rider at the door doesn't cover the name.
  const active = order && !isOver(order);
  if (active) put(`drop ${order.id}`, 'customer', house, `Order ${short(order.id)}`, order.drop, 215);
  if (!active || metres(drop, order.drop) > 1) put('next', 'customer other', house, 'Next order', drop, 215);
  for (const r of city.riders) {
    put(r.id, `rider ${r.online ? '' : 'offline'} ${chosenRider === r.id ? 'chosen' : ''}`, () => svg('circle', { r: 95 }), r.name, r);
  }
  // What the customer's app shows. It should follow the rider closely.
  if (active && live?.location) {
    put('seen', '', () => svg('circle', { r: 150, fill: 'none', stroke: '#2a5ca8', 'stroke-width': 22 }), '', live.location);
  }
  for (const [id, el] of markers) if (!seen.has(id)) (el.remove(), markers.delete(id));

  const rider = active && riderOf(order);
  const line = $('route');
  line.toggleAttribute('hidden', !rider);
  if (rider) {
    const [a, b] = [toMap(rider), toMap(nextStop(order))];
    for (const [name, value] of Object.entries({ x1: a.x, y1: a.y, x2: b.x, y2: b.y })) line.setAttribute(name, value);
  }
  const mover = city.riders.find((r) => r.id === chosenRider);
  $('map-hint').textContent = mover ? `Click the map to move ${mover.name}` : 'Click the map to choose where the next order goes';
  if (seen.has('seen')) $('map-hint').textContent += '. The blue ring is where the customer sees the rider';
}

const button = (who, text, work) => h('button', { className: who, textContent: text, onclick: (e) => act(e.currentTarget, work) });
const actions = (name, ...buttons) => h('div', { className: 'act' }, h('span', { textContent: name }), h('div', { className: 'row' }, ...buttons));

function nextActions(order) {
  const [shop, rider] = [restaurantOf(order), riderOf(order)];
  const cancel = (actor) => button('quiet', 'Cancel order', () => setStatus(actor, order, 'CANCELLED'));
  switch (order.status) {
    case 'PLACED':
      return [
        actions('Payments', button('bank', `Pay ₹${order.total}`, () => pay(order))),
        actions('Asha', cancel(city.customer)),
      ];
    case 'ACCEPTED':
      return [
        order.remakes > 0 && h('p', { className: 'hint', textContent: 'The food got lost on the way, so it is cooked again.' }),
        actions(shop.name, button('restaurant', 'Food is ready', () => setStatus(shop, order, 'READY')), cancel(shop)),
        actions('Payments', button('quiet', 'Send the payment again', () => pay(order))),
      ];
    case 'READY': {
      if (rider) {
        return actions(rider.name,
          button('rider', 'Pick up', () => setStatus(rider, order, 'PICKED_UP')),
          button('quiet', 'Drive to the restaurant', async () => void (rider.driving = true)),
          button('quiet', 'Give it back', () => giveBack(rider, order)));
      }
      const open = offers.filter((o) => o.order_id === order.id);
      if (open.length) {
        return [
          ...open.map((offer) => actions(offer.rider.name, button('rider', 'Accept offer', () => accept(offer)), button('quiet', 'Decline', () => decline(offer)))),
          h('p', { className: 'hint', textContent: 'Decline, or do nothing for 30 seconds, and the order goes to another rider.' }),
        ];
      }
      const waited = (Date.now() - Date.parse(order.ready_at)) / 1000;
      const online = city.riders.some((r) => r.online);
      const why = !online ? 'All riders are offline.' : waited > 20 ? 'No offer yet. Is the worker running? Start it with npm run dev:worker.' : 'Looking for a rider…';
      return h('p', { className: 'hint', textContent: why });
    }
    case 'PICKED_UP':
      return rider && actions(rider.name,
        button('rider', 'Deliver', () => setStatus(rider, order, 'DELIVERED')),
        button('quiet', 'Drive to the customer', async () => void (rider.driving = true)));
    default:
      return [
        order.cancel_reason && h('p', { className: 'hint', textContent: `Reason: ${order.cancel_reason}` }),
        order.refund_due && h('p', { className: 'hint', textContent: `It was paid, so ₹${order.refund_owed} must go back.` }),
        order.status === 'DELIVERED' && actions('Asha', button('quiet', 'Report a problem', () => report(order))),
      ];
  }
}

const clock = (time) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function drawTicket(order) {
  $('ticket').hidden = !order;
  if (!order) return;
  const open = offers.filter((o) => o.order_id === order.id).map((o) => o.offer_id);
  const waitedLong = order.status === 'READY' && !order.rider_id && Date.now() - Date.parse(order.ready_at) > 20_000;
  render('ticket-main', [order, open, waitedLong, city.riders.map((r) => r.online)], () => {
    const steps = [['Placed', 'placed_at'], ['Paid', 'paid_at'], ['Accepted', 'accepted_at'], ['Food ready', 'ready_at'],
      ['Rider found', 'assigned_at'], ['Picked up', 'picked_up_at'], ['Delivered', 'delivered_at']];
    const list = order.cancelled_at ? [...steps.filter(([, at]) => order[at]), ['Cancelled', 'cancelled_at']] : steps;
    return [
      h('h2', { textContent: `Order ${short(order.id)}` }),
      h('p', { className: 'sub', textContent: `${restaurantOf(order)?.name}: ${order.items.map((i) => `${i.qty} × ${i.name}`).join(', ')}, ₹${order.total}` }),
      h('p', { id: 'eta' }),
      h('ol', { className: 'steps' }, list.map(([name, at]) =>
        h('li', { className: at === 'cancelled_at' ? 'done cancelled' : order[at] ? 'done' : '' }, name, h('span', { textContent: order[at] ? clock(order[at]) : '' })))),
      !isOver(order) && h('h3', { textContent: 'What happens next' }),
      nextActions(order),
    ].flat();
  });
  $('eta').textContent = etaText(order);
}

function etaText(order) {
  if (isOver(order) || !live?.eta_at || live.order_id !== order.id) return '';
  const minutes = (ms) => `${Math.max(1, Math.round(ms / 60_000))} min`;
  const late = order.promised_at ? Date.parse(live.eta_at) - Date.parse(order.promised_at) : 0;
  const lost = order.rider_id && !live.rider_online ? " We lost the rider's signal." : '';
  return `Arrives in ${minutes(Date.parse(live.eta_at) - Date.now())}${late > 120_000 ? `, ${minutes(late)} later than promised` : ''}.${lost}`;
}

const statusText = { PLACED: 'Waiting for payment', ACCEPTED: 'With the restaurant', READY: 'Food ready', PICKED_UP: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

function draw() {
  if (!city) return;
  const order = orders.find((o) => o.id === selected);
  drawMap(order);
  drawTicket(order);

  render('orders', [orders, selected], () =>
    orders.length
      ? orders.slice(0, 12).map((o) =>
          h('button', { className: `card ${o.id === selected ? 'chosen' : ''}`, onclick: () => select(o.id) },
            h('span', {}, h('strong', { textContent: `Order ${short(o.id)}` }), `${restaurantOf(o)?.name}, ₹${o.total}`),
            h('span', { className: 'state', textContent: statusText[o.status] })))
      : h('p', { className: 'hint', textContent: 'No orders yet. Choose dishes on the right and place one.' }));

  const doing = (r) => {
    const job = jobOf(r);
    if (!r.online) return 'Offline';
    if (offers.some((o) => o.rider.id === r.id)) return 'Has an offer';
    return !job ? 'Free' : job.status === 'READY' ? `Collecting ${short(job.id)}` : `Delivering ${short(job.id)}`;
  };
  render('riders', city.riders.map((r) => [r.id, r.online, doing(r), chosenRider === r.id]), () =>
    city.riders.map((r) =>
      h('div', { className: `card ${chosenRider === r.id ? 'chosen' : ''}` },
        h('span', {}, h('strong', { textContent: r.name }), doing(r)),
        h('span', { className: 'row' },
          h('button', { textContent: chosenRider === r.id ? 'Stop moving' : 'Move', onclick: () => ((chosenRider = chosenRider === r.id ? null : r.id), draw()) }),
          h('button', {
            textContent: r.online ? 'Go offline' : 'Go online',
            title: 'Offline riders get no offers. One who just stops sending pings counts as offline after 60 seconds.',
            onclick: () => {
              if (r.online) call(r.name, 'POST', `/api/riders/${r.id}/offline`, { token: r.token });
              Object.assign(r, { online: !r.online, pinged: 0 });
              draw();
            },
          })))));
}

// ---------- operations ----------

async function loadOps() {
  const [late, riders, open] = await Promise.all(
    ['/api/ops/late-orders', '/api/riders', '/api/ops/problems?limit=10'].map((path) => call('Admin', 'GET', path, { token: admin, quiet: true })));
  if (!late.ok || !riders.ok || !open.ok) return late.error ?? riders.error ?? open.error;
  const online = riders.body.riders.filter((r) => r.online);
  const table = (heads, rows) => h('table', {}, h('tr', {}, heads.map((t) => h('th', { textContent: t }))), rows.map((row) => h('tr', {}, row.map((t) => h('td', { textContent: t })))));
  render('ops', [late.body, online, open.body], () => [
    open.body.problems.length
      ? table(['Problem', 'About', 'Since'], open.body.problems.map((p) => [p.kind.toLowerCase().replaceAll('_', ' '), p.order_id ? short(p.order_id) : p.subject, clock(p.created_at)]))
      : h('p', { className: 'hint', textContent: 'No open problems.' }),
    late.body.orders.length
      ? table(['Late order', 'Status', 'Late by', 'Why'], late.body.orders.slice(0, 20).map((o) => [short(o.order_id), statusText[o.status], `${Math.round(o.late_seconds / 60)} min`, o.explanation]))
      : h('p', { className: 'hint', textContent: 'No late orders.' }),
    online.length
      ? table(['Rider online', 'Slots used', 'Last ping'], online.map((r) => [r.name, `${r.slots_used} of ${r.capacity}`, clock(r.last_seen)]))
      : h('p', { className: 'hint', textContent: 'No riders online.' }),
  ]);
  return null;
}

$('admin-form').onsubmit = async (e) => {
  e.preventDefault();
  const res = await call('Admin', 'POST', '/api/auth/login', { body: { email: $('admin-email').value, password: $('admin-password').value } });
  if (!res.ok) return notify(res.error);
  if (res.body.user.role !== 'admin') return notify('This account is not an admin.');
  admin = res.body.token;
  $('admin-password').value = '';
  $('admin-form').hidden = true;
  notify(await loadOps());
};

// ---------- start ----------

for (let at = -4000; at <= 4000; at += 500) {
  const wide = at % 1000 === 0 ? 'road' : 'lane';
  $('map').append(svg('line', { class: wide, x1: at, x2: at, y1: -4000, y2: 4000 }), svg('line', { class: wide, y1: at, y2: at, x1: -6000, x2: 6000 }));
}
$('map').append(svg('line', { id: 'route', class: 'route' }));

$('map').onclick = (e) => {
  const place = toPlace(new DOMPoint(e.clientX, e.clientY).matrixTransform($('map').getScreenCTM().inverse()));
  const rider = city.riders.find((r) => r.id === chosenRider);
  if (rider) {
    Object.assign(rider, place, { driving: false });
    if (rider.online) ping(rider);
  } else {
    drop = place;
  }
  save();
  draw();
};
$('autopilot').onchange = () => (played = quietTicks = 0);
$('secret').value = secret;
$('secret').onchange = (e) => (secret = e.target.value.trim());
$('first-city').onclick = $('new-city').onclick = (e) => startCity(e.currentTarget);
$('restaurant').onchange = showMenu;
$('order-form').onsubmit = (e) => (e.preventDefault(), act(e.submitter ?? $('order-form').querySelector('button'), () => placeOrder(1)));
$('twice').onclick = (e) => act(e.currentTarget, () => placeOrder(2));
$('ask').onsubmit = (e) => {
  e.preventDefault();
  act($('ask').querySelector('button'), async () => {
    const res = await call('Asha', 'POST', '/api/support/ask', { token: city.customer.token, body: { question: $('question').value, order_id: selected } });
    if (!res.ok) return res;
    const { answer, source, delay_reason } = res.body;
    $('answer').hidden = false;
    $('answer').replaceChildren(
      h('p', { textContent: answer }),
      h('p', { className: 'hint', textContent: `${source === 'ai' ? 'The AI chose these sentences' : 'Answered without AI'}. Delay reason: ${delay_reason ?? 'none'}` }));
  });
};

checkHealth();
setInterval(() => document.hidden || checkHealth(), 30_000);
showCity();
if (city) await loadOrders();
loop();
