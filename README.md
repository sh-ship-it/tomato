# Tomato

Tomato is a food delivery backend for orders, restaurants, riders, payments, and live tracking.

## Product preview

![Tomato home page](docs/tomato-home.png)

## Architecture

```text
Customer / Restaurant / Rider
            |
         React UI
            |
      Express REST API
       /       |       \
  Orders   Dispatch    Payments
     |       worker        |
     +-------+------------+
             |
        PostgreSQL
             |
       SSE live tracking
```

How it works:

1. A customer creates an order through the API.
2. The restaurant accepts the order and marks it ready.
3. The API adds a dispatch job to PostgreSQL.
4. The background worker finds the nearest available rider.
5. The rider accepts the offer and sends location updates.
6. The customer receives order status, rider location, and ETA through SSE.

The database keeps the important rules safe: one order cannot go to two riders, and a rider cannot accept more orders than their capacity.

## APIs

### Authentication

- `POST /api/auth/register` - create a customer, restaurant, or rider
- `POST /api/auth/login` - receive a JWT token

### Orders

- `POST /api/orders` - create an order with an `Idempotency-Key` header
- `GET /api/orders/:id` - view an order
- `POST /api/orders/:id/status` - move an order through its allowed states
- `GET /api/orders/:id/track` - receive live updates using Server-Sent Events

Order states:

```text
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
```

Orders can be cancelled from `PLACED` or `ACCEPTED`.

### Riders

- `POST /api/riders/:id/location` - send a GPS update
- `GET /api/riders/:id/offers` - list rider offers
- `POST /api/riders/:id/offers/:offerId/accept` - accept an offer

Riders who have not sent a location update for 60 seconds are treated as offline.

### Payments and support

- `POST /api/payments/webhook` - receive a signed `payment.succeeded` event
- `POST /api/support/ask` - answer order questions using real order data
- `GET /docs` - open the Swagger API documentation

### Evaluation hook

When `ENABLE_EVAL_ACTORS=true`, this endpoint creates test users and returns their tokens:

```http
POST /api/eval/actors
```

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 40.7128, "lng": -74.006 },
  "rider_capacity": 2
}
```

## Run locally

You need Node.js and PostgreSQL, or a Neon database URL.

```bash
npm install
```

Copy `.env.example` to `.env` and set `DATABASE_URL` and `JWT_SECRET`.

Start the API:

```bash
npm run dev
```

Open:

```text
http://localhost:3000
http://localhost:3000/docs
```

## Build and production start

Build the React UI:

```bash
npm run build
```

Start the production server:

```bash
npm start
```

For Render:

```text
Build Command: npm ci --include=dev && npm run build
Start Command: npm start
Health Check Path: /health
```

Required production variables:

```text
DATABASE_URL=your-postgres-url
JWT_SECRET=your-long-random-secret
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL_ACTORS=true
```

## Tech stack

- React - simple frontend
- Express.js - HTTP API
- Node.js - server runtime
- PostgreSQL / Neon - data storage
- JWT - login and roles
- Zod - input validation
- SSE - live order tracking
- Swagger - API documentation
- Vite - frontend build

## Future work

- Build full customer, restaurant, and rider dashboards
- Add Redis for larger dispatch workloads
- Improve route and ETA calculations
- Add rate limiting, monitoring, and more race-condition tests
