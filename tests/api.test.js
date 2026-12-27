import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { migrate, pool, query } from '../src/db.js';
import { app } from '../src/server.js';
import { runDispatchCycle } from '../src/dispatch-worker.js';
import { classifyDelayReason } from '../src/support.js';
import { emitOrderEvent, orderEvents } from '../src/events.js';
import { errorHandler } from '../src/errors.js';

let server;
let baseUrl;

function listen() {
  return new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

async function request(path, { method = 'GET', token, body, headers = {}, raw } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body && !raw ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined)
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: response.status, json, text, headers: response.headers };
}

async function register(role, extra = {}) {
  const email = `${role}-${crypto.randomUUID()}@tomato.test`;
  const result = await request('/api/auth/register', {
    method: 'POST',
    body: { name: `${role} user`, email, password: 'password1', role, ...extra }
  });
  assert.equal(result.status, 201, result.text);
  return result.json;
}

function signWebhook(payload) {
  const raw = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = crypto.createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(`${timestamp}.${raw}`).digest('hex');
  return { raw, signature: `t=${timestamp},v1=${digest}` };
}

async function pay(orderId, amount, eventId = crypto.randomUUID()) {
  const payload = { id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } };
  const signed = signWebhook(payload);
  return request('/api/payments/webhook', {
    method: 'POST',
    raw: signed.raw,
    headers: { 'content-type': 'application/json', 'X-Signature': signed.signature }
  });
}

before(async () => {
  await migrate();
  await listen();
});

beforeEach(async () => {
  await query(`
    TRUNCATE payment_events, rider_location_history, assignments, offers, dispatch_jobs,
             idempotency_keys, orders, restaurants, riders, users CASCADE
  `);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

test('support ask loads the order by order_id', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Dosa', quantity: 1, unit_price: 120 }],
      delivery_lat: 12.98,
      delivery_lng: 77.6
    }
  });
  assert.equal(created.status, 201, created.text);
  const support = await request('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { order_id: created.json.id, question: 'Where is my order?' }
  });
  assert.equal(support.status, 200, support.text);
  assert.equal(support.json.order_id, created.json.id);
  assert.equal(support.json.status, 'PLACED');
});

test('restaurants start without Null Island coordinates and can set location', async () => {
  const restaurant = await register('restaurant');
  const profile = await request(`/api/restaurants/${restaurant.user.id}`, { token: restaurant.token });
  assert.equal(profile.status, 200, profile.text);
  assert.equal(profile.json.lat, null);
  assert.equal(profile.json.lng, null);

  const customer = await register('customer');
  const blocked = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Idli', quantity: 1, unit_price: 80 }],
      delivery_lat: 12.97,
      delivery_lng: 77.59
    }
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error.code, 'RESTAURANT_LOCATION_REQUIRED');

  const located = await request(`/api/restaurants/${restaurant.user.id}/location`, {
    method: 'POST',
    token: restaurant.token,
    body: { lat: 12.9716, lng: 77.5946 }
  });
  assert.equal(located.status, 200, located.text);
  assert.equal(located.json.lat, 12.9716);
});

test('orders require delivery coordinates and do not inherit restaurant location', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const missing = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Vada', quantity: 2, unit_price: 40 }]
    }
  });
  assert.equal(missing.status, 400);

  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Vada', quantity: 2, unit_price: 40 }],
      delivery_lat: 13.05,
      delivery_lng: 77.62
    }
  });
  assert.equal(created.status, 201, created.text);
  const fetched = await request(`/api/orders/${created.json.id}`, { token: customer.token });
  assert.equal(fetched.json.delivery_lat, 13.05);
  assert.equal(fetched.json.delivery_lng, 77.62);
});

test('dispatch offers the rider nearest the restaurant, not the dropoff', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const nearRestaurant = await register('rider');
  const nearCustomer = await register('rider');
  await request(`/api/riders/${nearRestaurant.user.id}/location`, {
    method: 'POST', token: nearRestaurant.token, body: { lat: 12.9705, lng: 77.5905 }
  });
  await request(`/api/riders/${nearCustomer.user.id}/location`, {
    method: 'POST', token: nearCustomer.token, body: { lat: 13.08, lng: 77.70 }
  });

  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Biryani', quantity: 1, unit_price: 220 }],
      delivery_lat: 13.08,
      delivery_lng: 77.70
    }
  });
  assert.equal((await pay(created.json.id, 220)).status, 200);
  assert.equal((await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'ACCEPTED' } })).status, 200);
  assert.equal((await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'READY' } })).status, 200);

  await runDispatchCycle();
  const restaurantOffers = await request(`/api/riders/${nearRestaurant.user.id}/offers`, { token: nearRestaurant.token });
  const customerOffers = await request(`/api/riders/${nearCustomer.user.id}/offers`, { token: nearCustomer.token });
  assert.equal(restaurantOffers.json.offers.length, 1);
  assert.equal(customerOffers.json.offers.length, 0);
});

test('payment requires amount and cannot succeed after cancel', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Tea', quantity: 1, unit_price: 20 }],
      delivery_lat: 12.97,
      delivery_lng: 77.59
    }
  });

  const missingAmount = { id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: created.json.id } };
  const signedMissing = signWebhook(missingAmount);
  const omitted = await request('/api/payments/webhook', {
    method: 'POST', raw: signedMissing.raw, headers: { 'content-type': 'application/json', 'X-Signature': signedMissing.signature }
  });
  assert.equal(omitted.status, 400);
  assert.equal(omitted.json.error.code, 'PAYMENT_AMOUNT_REQUIRED');

  assert.equal((await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: customer.token, body: { status: 'CANCELLED' } })).status, 200);
  const cancelledPay = await pay(created.json.id, 20);
  assert.equal(cancelledPay.status, 409);
  assert.equal(cancelledPay.json.error.code, 'ORDER_CANCELLED');
  const order = await request(`/api/orders/${created.json.id}`, { token: customer.token });
  assert.equal(order.json.payment_status, 'PENDING');
});

test('concurrent creates with the same Idempotency-Key replay instead of 500', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const key = crypto.randomUUID();
  const body = {
    restaurant_id: restaurant.user.id,
    items: [{ name: 'Coffee', quantity: 1, unit_price: 50 }],
    delivery_lat: 12.97,
    delivery_lng: 77.6
  };
  const [first, second] = await Promise.all([
    request('/api/orders', { method: 'POST', token: customer.token, headers: { 'Idempotency-Key': key }, body }),
    request('/api/orders', { method: 'POST', token: customer.token, headers: { 'Idempotency-Key': key }, body })
  ]);
  assert.ok([200, 201].includes(first.status), first.text);
  assert.ok([200, 201].includes(second.status), second.text);
  assert.equal(first.json.id, second.json.id);
  const listed = await request('/api/orders', { token: customer.token });
  assert.equal(listed.json.orders.length, 1);
});

test('stale RUNNING dispatch jobs are requeued', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const rider = await register('rider');
  await request(`/api/riders/${rider.user.id}/location`, {
    method: 'POST', token: rider.token, body: { lat: 12.97, lng: 77.59 }
  });
  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Soup', quantity: 1, unit_price: 90 }],
      delivery_lat: 12.98,
      delivery_lng: 77.6
    }
  });
  await pay(created.json.id, 90);
  await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'ACCEPTED' } });
  await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'READY' } });
  await query(`UPDATE dispatch_jobs SET status = 'RUNNING', updated_at = now() - interval '2 minutes' WHERE order_id = $1`, [created.json.id]);
  await runDispatchCycle();
  const offers = await request(`/api/riders/${rider.user.id}/offers`, { token: rider.token });
  assert.equal(offers.json.offers.length, 1);
});

test('a throwing SSE listener does not break emitOrderEvent', () => {
  const channel = 'order:listener-test';
  const seen = [];
  const bad = () => { throw new Error('write failed'); };
  const good = (event) => seen.push(event.type);
  orderEvents.on(channel, bad);
  orderEvents.on(channel, good);
  emitOrderEvent('listener-test', { type: 'order.status' });
  orderEvents.off(channel, bad);
  orderEvents.off(channel, good);
  assert.deepEqual(seen, ['order.status']);
});

test('eval actors require the evaluation secret', async () => {
  const denied = await request('/api/eval/actors', { method: 'POST', body: { riders: 0, restaurants: 0, customers: 1 } });
  assert.equal(denied.status, 401);
  const allowed = await request('/api/eval/actors', {
    method: 'POST',
    headers: { 'X-Eval-Secret': process.env.EVAL_ACTORS_SECRET },
    body: { riders: 0, restaurants: 1, customers: 0, near: { lat: 12.97, lng: 77.59 } }
  });
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.json.restaurants.length, 1);
});

test('500 responses hide internal error messages', async () => {
  const req = { path: '/boom' };
  let statusCode;
  let payload;
  const res = {
    headersSent: false,
    status(code) { statusCode = code; return this; },
    json(body) { payload = body; }
  };
  errorHandler(new Error('relation "secrets" does not exist'), req, res, () => {});
  assert.equal(statusCode, 500);
  assert.equal(payload.error.message, 'Internal server error');
});

test('assigned READY orders are classified as rider assigned', () => {
  const delay = classifyDelayReason({ status: 'READY', assigned_rider_id: 'rider-1', payment_status: 'SUCCEEDED' });
  assert.equal(delay.code, 'RIDER_ASSIGNED');
});

test('riders can go offline, decline offers, and tracking accepts query tokens', async () => {
  const restaurant = await register('restaurant', { lat: 12.97, lng: 77.59 });
  const customer = await register('customer');
  const rider = await register('rider');
  await request(`/api/riders/${rider.user.id}/location`, {
    method: 'POST', token: rider.token, body: { lat: 12.97, lng: 77.59 }
  });
  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: {
      restaurant_id: restaurant.user.id,
      items: [{ name: 'Wrap', quantity: 1, unit_price: 150 }],
      delivery_lat: 12.99,
      delivery_lng: 77.61
    }
  });
  await pay(created.json.id, 150);
  await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'ACCEPTED' } });
  await request(`/api/orders/${created.json.id}/status`, { method: 'POST', token: restaurant.token, body: { status: 'READY' } });
  await runDispatchCycle();
  const offers = await request(`/api/riders/${rider.user.id}/offers`, { token: rider.token });
  assert.equal(offers.json.offers.length, 1);
  const declined = await request(`/api/riders/${rider.user.id}/offers/${offers.json.offers[0].offer_id}/decline`, {
    method: 'POST', token: rider.token
  });
  assert.equal(declined.status, 200, declined.text);

  const offline = await request(`/api/riders/${rider.user.id}/status`, {
    method: 'POST', token: rider.token, body: { status: 'OFFLINE', capacity: 3 }
  });
  assert.equal(offline.status, 200, offline.text);
  assert.equal(offline.json.status, 'OFFLINE');
  assert.equal(offline.json.capacity, 3);

  const track = await fetch(`${baseUrl}/api/orders/${created.json.id}/track?access_token=${customer.token}`);
  assert.equal(track.status, 200);
  assert.match(track.headers.get('content-type'), /text\/event-stream/);
  track.body.cancel();
});
