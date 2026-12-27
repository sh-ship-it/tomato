import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import { migrate, pool, query } from './db.js';
import { AppError, asyncHandler, errorHandler, notFound } from './errors.js';
import { auth, authWithQueryToken, createUser, signToken } from './auth.js';
import { acceptOffer, declineOffer, startDispatchWorker } from './dispatch-worker.js';
import { createOrder, getOrder, listOrders, canViewOrder, transitionOrder, markPaymentSucceeded, estimateEtaMinutes } from './order-service.js';
import { answerSupport } from './support.js';
import { emitOrderEvent, orderEvents } from './events.js';
import { openapi } from './openapi.js';
import { assertRuntimeSecrets, paymentWebhookSecret, secretsEqual } from './config.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use((req, res, next) => {
  if (req.path === '/api/payments/webhook') express.raw({ type: '*/*', limit: '1mb' })(req, res, next);
  else express.json({ limit: '1mb' })(req, res, next);
});
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.get('/health', asyncHandler(async (req, res) => { await query('SELECT 1'); res.json({ ok: true, service: 'tomato' }); }));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.get('/openapi.json', (req, res) => res.json(openapi));

const coordinate = {
  lat: z.number().gte(-90).lte(90),
  lng: z.number().gte(-180).lte(180)
};
const registerSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  lat: coordinate.lat.optional(),
  lng: coordinate.lng.optional()
}).refine((body) => (body.lat == null) === (body.lng == null), { message: 'lat and lng must be provided together' });
app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const body = registerSchema.parse(req.body);
  try { const user = await createUser(body); res.status(201).json({ user, token: signToken(user) }); }
  catch (error) { if (error.code === '23505') throw new AppError(409, 'EMAIL_EXISTS', 'Email already registered'); throw error; }
}));
app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
  const { rows } = await query('SELECT id, name, email, role, password_hash FROM users WHERE email = $1', [body.email.toLowerCase()]);
  const bcrypt = await import('bcryptjs');
  if (!rows[0] || !(await bcrypt.default.compare(body.password, rows[0].password_hash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  const { password_hash, ...user } = rows[0];
  res.json({ user, token: signToken(user) });
}));

app.get('/api/restaurants/:id', auth('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  const { rows } = await query(
    'SELECT r.id, u.name, r.lat, r.lng FROM restaurants r JOIN users u ON u.id = r.id WHERE r.id = $1',
    [req.params.id]
  );
  if (!rows[0]) throw notFound('Restaurant');
  res.json(rows[0]);
}));
app.post('/api/restaurants/:id/location', auth('restaurant', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'restaurant' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'A restaurant can only update its own location');
  const body = z.object(coordinate).parse(req.body);
  const result = await query(
    'UPDATE restaurants SET lat = $2, lng = $3 WHERE id = $1 RETURNING id, lat, lng',
    [req.params.id, body.lat, body.lng]
  );
  if (!result.rows[0]) throw notFound('Restaurant');
  res.json(result.rows[0]);
}));

const orderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(z.object({ name: z.string().min(1), quantity: z.number().int().positive(), unit_price: z.number().nonnegative() })).min(1),
  total: z.number().nonnegative().optional(),
  delivery_lat: coordinate.lat,
  delivery_lng: coordinate.lng
});
app.post('/api/orders', auth('customer'), asyncHandler(async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  const body = orderSchema.parse(req.body);
  const calculated = body.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
  if (body.total !== undefined && Math.abs(body.total - calculated) > 0.01) throw new AppError(400, 'TOTAL_MISMATCH', 'total must equal the sum of items');
  const order = await createOrder({ customerId: req.user.id, restaurantId: body.restaurant_id, items: body.items, total: Number((body.total ?? calculated).toFixed(2)), deliveryLat: body.delivery_lat, deliveryLng: body.delivery_lng, idempotencyKey: key });
  res.status(order.idempotent_replay ? 200 : 201).json(order);
}));

app.get('/api/orders', auth('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  res.json({ orders: await listOrders(req.user) });
}));

app.get('/api/orders/:id', auth('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) throw notFound('Order');
  if (!canViewOrder(order, req.user)) throw new AppError(403, 'FORBIDDEN', 'You cannot view this order');
  res.json(order);
}));

app.post('/api/orders/:id/status', auth('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  const body = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) }).parse(req.body);
  res.json(await transitionOrder({ orderId: req.params.id, actor: req.user, nextStatus: body.status }));
}));

app.post('/api/riders/:id/location', auth('rider', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'A rider can only update their own location');
  const body = z.object(coordinate).parse(req.body);
  const result = await query(`UPDATE riders SET lat = $2, lng = $3, last_seen_at = now(), status = 'ONLINE' WHERE id = $1 RETURNING id, lat, lng, status, capacity, last_seen_at`, [req.params.id, body.lat, body.lng]);
  if (!result.rows[0]) throw notFound('Rider');
  await query('INSERT INTO rider_location_history(rider_id, lat, lng) VALUES($1,$2,$3)', [req.params.id, body.lat, body.lng]);
  const active = await query('SELECT a.order_id, o.delivery_lat, o.delivery_lng FROM assignments a JOIN orders o ON o.id = a.order_id WHERE a.rider_id = $1 AND a.completed_at IS NULL', [req.params.id]);
  for (const row of active.rows) emitOrderEvent(row.order_id, {
    type: 'rider.location', lat: body.lat, lng: body.lng,
    eta_minutes: estimateEtaMinutes(body.lat, body.lng, row.delivery_lat, row.delivery_lng)
  });
  res.json(result.rows[0]);
}));

app.post('/api/riders/:id/status', auth('rider', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'A rider can only update their own status');
  const body = z.object({
    status: z.enum(['ONLINE', 'OFFLINE']).optional(),
    capacity: z.number().int().positive().max(20).optional()
  }).refine((value) => value.status !== undefined || value.capacity !== undefined, { message: 'status or capacity is required' }).parse(req.body);
  const current = await query('SELECT id, lat, lng, status, capacity, last_seen_at FROM riders WHERE id = $1', [req.params.id]);
  if (!current.rows[0]) throw notFound('Rider');
  if (body.status === 'ONLINE' && (current.rows[0].lat == null || current.rows[0].lng == null)) {
    throw new AppError(409, 'LOCATION_REQUIRED', 'A rider must send a location ping before going online');
  }
  const result = await query(
    `UPDATE riders SET
       status = COALESCE($2, status),
       capacity = COALESCE($3, capacity),
       last_seen_at = CASE WHEN $2 = 'ONLINE' THEN now() ELSE last_seen_at END
     WHERE id = $1
     RETURNING id, lat, lng, status, capacity, last_seen_at`,
    [req.params.id, body.status ?? null, body.capacity ?? null]
  );
  res.json(result.rows[0]);
}));

app.get('/api/riders/:id/offers', auth('rider', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'Cannot view another rider offers');
  const { rows } = await query(`SELECT id AS offer_id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now() ORDER BY created_at`, [req.params.id]);
  res.json({ offers: rows });
}));

app.post('/api/riders/:id/offers/:offerId/accept', auth('rider', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'Cannot accept another rider offer');
  const result = await acceptOffer({ riderId: req.params.id, offerId: req.params.offerId });
  if (result.error === 'NOT_FOUND') throw notFound('Offer');
  if (result.error) throw new AppError(409, `OFFER_${result.error}`, `Offer cannot be accepted: ${result.error.toLowerCase()}`);
  res.json({ accepted: true, order_id: result.orderId });
}));

app.post('/api/riders/:id/offers/:offerId/decline', auth('rider', 'admin'), asyncHandler(async (req, res) => {
  if (req.user.role === 'rider' && req.user.id !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'Cannot decline another rider offer');
  const result = await declineOffer({ riderId: req.params.id, offerId: req.params.offerId });
  if (result.error === 'NOT_FOUND') throw notFound('Offer');
  if (result.error) throw new AppError(409, `OFFER_${result.error}`, `Offer cannot be declined: ${result.error.toLowerCase()}`);
  res.json({ declined: true, order_id: result.orderId });
}));

app.get('/api/orders/:id/track', authWithQueryToken('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) throw notFound('Order');
  if (!canViewOrder(order, req.user)) throw new AppError(403, 'FORBIDDEN', 'You cannot track this order');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const channel = `order:${req.params.id}`;
  let keepAlive;
  const send = (event) => {
    try { res.write(`event: ${event.type || 'update'}\ndata: ${JSON.stringify(event)}\n\n`); }
    catch { cleanup(); }
  };
  const cleanup = () => { clearInterval(keepAlive); orderEvents.off(channel, send); };
  send({ type: 'snapshot', order });
  orderEvents.on(channel, send);
  keepAlive = setInterval(() => {
    try { res.write(': keep-alive\n\n'); } catch { cleanup(); }
  }, 15_000);
  req.on('close', cleanup);
}));

app.post('/api/payments/webhook', asyncHandler(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
  const signature = req.get('X-Signature') || '';
  const match = /^t=(\d+),v1=([a-f0-9]+)$/i.exec(signature);
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed payment signature');
  const timestamp = Number(match[1]);
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) throw new AppError(401, 'STALE_SIGNATURE', 'Payment signature is too old');
  const expected = crypto.createHmac('sha256', paymentWebhookSecret()).update(`${timestamp}.${raw.toString('utf8')}`).digest('hex');
  const supplied = Buffer.from(match[2], 'hex');
  if (supplied.length !== Buffer.from(expected, 'hex').length || !crypto.timingSafeEqual(supplied, Buffer.from(expected, 'hex'))) throw new AppError(401, 'INVALID_SIGNATURE', 'Payment signature does not match');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'INVALID_JSON', 'Webhook body must be JSON'); }
  if (body.type !== 'payment.succeeded' || !body.id || !body.data?.order_id) throw new AppError(400, 'INVALID_PAYMENT_EVENT', 'Expected payment.succeeded with id and data.order_id');
  if (body.data.amount === undefined || body.data.amount === null) throw new AppError(400, 'PAYMENT_AMOUNT_REQUIRED', 'Payment amount is required');
  const result = await markPaymentSucceeded({ eventId: body.id, orderId: body.data.order_id, amount: body.data.amount, payload: body });
  res.json({ received: true, duplicate: result.duplicate === true });
}));

app.post('/api/support/ask', auth('customer', 'restaurant', 'rider', 'admin'), asyncHandler(async (req, res) => {
  const body = z.object({ order_id: z.string().min(1), question: z.string().min(1).max(500) }).parse(req.body);
  const order = await getOrder(body.order_id);
  if (!order) throw notFound('Order');
  if (!canViewOrder(order, req.user)) throw new AppError(403, 'FORBIDDEN', 'You cannot ask about this order');
  res.json(await answerSupport({ orderId: body.order_id, question: body.question }));
}));

function evalEnabled() { return ['1', 'true', 'yes'].includes(String(process.env.ENABLE_EVAL_ACTORS || '').toLowerCase()); }
app.post('/api/eval/actors', asyncHandler(async (req, res) => {
  const evalSecret = process.env.EVAL_ACTORS_SECRET || '';
  if (!evalEnabled() || !evalSecret) throw new AppError(404, 'NOT_FOUND', 'Evaluation hooks are disabled');
  if (!secretsEqual(req.get('X-Eval-Secret') || '', evalSecret)) throw new AppError(401, 'UNAUTHORIZED', 'Valid evaluation secret required');
  const body = z.object({ riders: z.number().int().min(0).max(500).default(1), restaurants: z.number().int().min(0).max(100).default(1), customers: z.number().int().min(0).max(500).default(1), near: z.object({ lat: z.number(), lng: z.number() }).default({ lat: 0, lng: 0 }), rider_capacity: z.number().int().positive().max(20).default(2) }).parse(req.body);
  const make = async (role, index) => {
    const user = await createUser({ name: `Eval ${role} ${index + 1}`, email: `eval-${role}-${crypto.randomUUID()}@tomato.local`, password: crypto.randomUUID(), role });
    if (role === 'rider') {
      await query('UPDATE riders SET capacity = $2, lat = $3, lng = $4, last_seen_at = now(), status = \'ONLINE\' WHERE id = $1', [user.id, body.rider_capacity, body.near.lat, body.near.lng]);
    } else if (role === 'restaurant') {
      await query('UPDATE restaurants SET lat = $2, lng = $3 WHERE id = $1', [user.id, body.near.lat, body.near.lng]);
    }
    return { id: user.id, token: signToken(user), ...(role === 'rider' ? { capacity: body.rider_capacity } : {}) };
  };
  const riders = [], restaurants = [], customers = [];
  for (let i = 0; i < body.riders; i++) riders.push(await make('rider', i));
  for (let i = 0; i < body.restaurants; i++) restaurants.push(await make('restaurant', i));
  for (let i = 0; i < body.customers; i++) customers.push(await make('customer', i));
  res.json({ riders, restaurants, customers });
}));

async function attachUi() {
  const clientDist = path.resolve(__dirname, '../client/dist');
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => req.path.startsWith('/api') || req.path === '/docs' || req.path === '/openapi.json' ? next() : res.sendFile(path.join(clientDist, 'index.html'), (error) => error && next()));
    return;
  }
  if (process.env.NODE_ENV === 'test') return;
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    configFile: path.resolve(__dirname, '../client/vite.config.js'),
    server: { middlewareMode: true },
    appType: 'spa'
  });
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/health' || req.path === '/openapi.json' || req.path.startsWith('/docs')) return next();
    vite.middlewares(req, res, next);
  });
}

function attachTerminalHandlers() {
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.use(errorHandler);
}

if (process.env.NODE_ENV === 'test') {
  attachTerminalHandlers();
} else {
  try {
    assertRuntimeSecrets();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  attachUi().then(() => {
    attachTerminalHandlers();
    return migrate();
  }).then(() => {
    app.listen(port, () => console.log(`Tomato API listening on port ${port}`));
    startDispatchWorker();
  }).catch((error) => { console.error('Failed to start Tomato', error); process.exit(1); });
}

export { app, pool };
