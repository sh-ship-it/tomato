import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { emitOrderEvent } from './events.js';

const radiusKm = Number(process.env.DISPATCH_RADIUS_KM || 8);
let timer;
let cycleRunning = false;

const distanceSql = `(
  6371 * 2 * asin(sqrt(
    power(sin(radians((rest.lat - r.lat) / 2)), 2) +
    cos(radians(rest.lat)) * cos(radians(r.lat)) * power(sin(radians((rest.lng - r.lng) / 2)), 2)
  ))
)`;

export function startDispatchWorker() {
  timer = setInterval(runDispatchCycle, 500);
  timer.unref?.();
  runDispatchCycle().catch(console.error);
}

export function stopDispatchWorker() { if (timer) clearInterval(timer); }

export async function runDispatchCycle() {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
  await query("UPDATE riders SET status = 'OFFLINE' WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at < now() - interval '60 seconds')");
  await query(`
    UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now(), updated_at = now()
    WHERE status = 'RUNNING' AND updated_at < now() - interval '30 seconds'
  `);
  await expireOffers();
  const jobs = await query(`
    UPDATE dispatch_jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = now()
    WHERE order_id IN (
      SELECT order_id FROM dispatch_jobs WHERE status = 'QUEUED' AND next_run_at <= now()
      ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT 25
    )
    RETURNING order_id
  `);
  for (const job of jobs.rows) {
    try { await dispatchOrder(job.order_id); }
    catch (error) {
      console.error('dispatch job failed', job.order_id, error.message);
      await query("UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now() + interval '2 seconds', updated_at = now() WHERE order_id = $1", [job.order_id]);
    }
  }
  } finally {
    cycleRunning = false;
  }
}

async function expireOffers() {
  const expired = await withTransaction(async (client) => {
    const result = await client.query(`
      UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= now()
      RETURNING order_id
    `);
    for (const row of result.rows) {
      await client.query(`UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE order_id = $1`, [row.order_id]);
    }
    return result.rows;
  });
  for (const row of expired) emitOrderEvent(row.order_id, { type: 'offer.expired' });
}

async function dispatchOrder(orderId) {
  const result = await withTransaction(async (client) => {
    const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = orderResult.rows[0];
    if (!order || order.status !== 'READY' || order.assigned_rider_id) {
      await client.query("UPDATE dispatch_jobs SET status = 'DONE', updated_at = now() WHERE order_id = $1", [orderId]);
      return { kind: 'done' };
    }
    const restaurant = await client.query('SELECT lat, lng FROM restaurants WHERE id = $1', [order.restaurant_id]);
    if (restaurant.rows[0]?.lat == null || restaurant.rows[0]?.lng == null) {
      await client.query("UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now() + interval '2 seconds', updated_at = now() WHERE order_id = $1", [orderId]);
      return { kind: 'waiting' };
    }
    const candidates = await client.query(`
      SELECT r.id, r.lat, r.lng, ${distanceSql} AS distance_km
      FROM riders r
      JOIN orders o ON o.id = $1
      JOIN restaurants rest ON rest.id = o.restaurant_id
      WHERE r.status = 'ONLINE' AND r.lat IS NOT NULL AND r.lng IS NOT NULL
        AND rest.lat IS NOT NULL AND rest.lng IS NOT NULL
        AND r.last_seen_at >= now() - interval '60 seconds'
        AND ${distanceSql} <= $2
        AND (SELECT count(*) FROM assignments a WHERE a.rider_id = r.id AND a.completed_at IS NULL)
            + (SELECT count(*) FROM offers ofr WHERE ofr.rider_id = r.id AND ofr.status = 'PENDING') < r.capacity
        AND NOT EXISTS (SELECT 1 FROM offers ofr WHERE ofr.order_id = o.id AND ofr.status = 'PENDING')
      ORDER BY distance_km ASC LIMIT 20
    `, [orderId, radiusKm]);
    for (const candidate of candidates.rows) {
      const riderResult = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [candidate.id]);
      const rider = riderResult.rows[0];
      if (!rider || rider.status !== 'ONLINE' || !rider.last_seen_at || (Date.now() - new Date(rider.last_seen_at).getTime()) > 60_000) continue;
      const load = await client.query(`
        SELECT
          (SELECT count(*) FROM assignments WHERE rider_id = $1 AND completed_at IS NULL)::int AS active,
          (SELECT count(*) FROM offers WHERE rider_id = $1 AND status = 'PENDING')::int AS pending
      `, [rider.id]);
      if (Number(load.rows[0].active) + Number(load.rows[0].pending) >= rider.capacity) continue;
      const offerId = crypto.randomUUID();
      await client.query(`INSERT INTO offers(id, order_id, rider_id, expires_at) VALUES($1,$2,$3,now() + interval '30 seconds')`, [offerId, orderId, rider.id]);
      await client.query("UPDATE dispatch_jobs SET status = 'DONE', updated_at = now() WHERE order_id = $1", [orderId]);
      return { kind: 'offered', offerId, riderId: rider.id, distanceKm: Number(candidate.distance_km) };
    }
    await client.query("UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now() + interval '2 seconds', updated_at = now() WHERE order_id = $1", [orderId]);
    return { kind: 'waiting' };
  });
  if (result.kind === 'offered') emitOrderEvent(orderId, { type: 'rider.offer', offer_id: result.offerId, rider_id: result.riderId, distance_km: result.distanceKm });
}

export async function acceptOffer({ riderId, offerId }) {
  const result = await withTransaction(async (client) => {
    const offerResult = await client.query(`SELECT ofr.*, o.status AS order_status, o.assigned_rider_id
      FROM offers ofr JOIN orders o ON o.id = ofr.order_id WHERE ofr.id = $1 AND ofr.rider_id = $2 FOR UPDATE`, [offerId, riderId]);
    const offer = offerResult.rows[0];
    if (!offer) return { error: 'NOT_FOUND' };
    if (offer.status !== 'PENDING' || new Date(offer.expires_at) <= new Date()) return { error: 'EXPIRED' };
    if (offer.order_status !== 'READY' || offer.assigned_rider_id) return { error: 'UNAVAILABLE' };
    const riderResult = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
    const rider = riderResult.rows[0];
    if (!rider || rider.status !== 'ONLINE' || !rider.last_seen_at || (Date.now() - new Date(rider.last_seen_at).getTime()) > 60_000) return { error: 'OFFLINE' };
    const load = await client.query(
      'SELECT count(*)::int AS active FROM assignments WHERE rider_id = $1 AND completed_at IS NULL',
      [riderId]
    );
    if (Number(load.rows[0].active) >= rider.capacity) return { error: 'CAPACITY' };
    await client.query('INSERT INTO assignments(id, order_id, rider_id) VALUES($1,$2,$3)', [crypto.randomUUID(), offer.order_id, riderId]);
    await client.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [offerId]);
    await client.query("UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'PENDING' AND id <> $2", [offer.order_id, offerId]);
    await client.query('UPDATE orders SET assigned_rider_id = $2, updated_at = now() WHERE id = $1', [offer.order_id, riderId]);
    const remaining = rider.capacity - (Number(load.rows[0].active) + 1);
    if (remaining <= 0) {
      await client.query("UPDATE offers SET status = 'EXPIRED' WHERE rider_id = $1 AND status = 'PENDING'", [riderId]);
    }
    return { orderId: offer.order_id };
  });
  if (result.error) return result;
  emitOrderEvent(result.orderId, { type: 'rider.assigned', rider_id: riderId, offer_id: offerId });
  return result;
}

export async function declineOffer({ riderId, offerId }) {
  const result = await withTransaction(async (client) => {
    const offerResult = await client.query(
      'SELECT * FROM offers WHERE id = $1 AND rider_id = $2 FOR UPDATE',
      [offerId, riderId]
    );
    const offer = offerResult.rows[0];
    if (!offer) return { error: 'NOT_FOUND' };
    if (offer.status !== 'PENDING' || new Date(offer.expires_at) <= new Date()) return { error: 'EXPIRED' };
    await client.query("UPDATE offers SET status = 'DECLINED' WHERE id = $1", [offerId]);
    await client.query(
      "UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = now(), updated_at = now() WHERE order_id = $1",
      [offer.order_id]
    );
    return { orderId: offer.order_id };
  });
  if (result.error) return result;
  emitOrderEvent(result.orderId, { type: 'offer.declined', rider_id: riderId, offer_id: offerId });
  return result;
}
