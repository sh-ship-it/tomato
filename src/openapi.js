const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const jsonBody = (schema, example) => ({
  required: true,
  content: { 'application/json': { schema: ref(schema), ...(example ? { example } : {}) } }
});
const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'string' } });

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Delivery API', version: '1.0.0', description: 'Order, dispatch, rider location, payment and live tracking API.' },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
      RegisterRequest: { type: 'object', required: ['name', 'email', 'password'], properties: { name: { type: 'string', example: 'Demo Customer' }, email: { type: 'string', format: 'email', example: 'demo@example.com' }, password: { type: 'string', format: 'password', example: 'password123' }, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'], default: 'customer' } } },
      LoginRequest: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', format: 'email' }, password: { type: 'string', format: 'password' } } },
      OrderItem: { type: 'object', required: ['name', 'quantity', 'unit_price'], properties: { name: { type: 'string', example: 'Burger' }, quantity: { type: 'integer', minimum: 1, example: 1 }, unit_price: { type: 'number', minimum: 0, example: 15 } } },
      CreateOrderRequest: { type: 'object', required: ['restaurant_id', 'items'], properties: { restaurant_id: { type: 'string', example: 'restaurant-id' }, items: { type: 'array', minItems: 1, items: ref('OrderItem') }, total: { type: 'number', example: 15 }, delivery_lat: { type: 'number', example: 40.7128 }, delivery_lng: { type: 'number', example: -74.006 } } },
      StatusRequest: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'], example: 'ACCEPTED' } } },
      LocationRequest: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', example: 40.7128 }, lng: { type: 'number', example: -74.006 } } },
      EvalActorsRequest: { type: 'object', properties: { riders: { type: 'integer', default: 1, example: 2 }, restaurants: { type: 'integer', default: 1, example: 1 }, customers: { type: 'integer', default: 1, example: 1 }, near: { type: 'object', properties: { lat: { type: 'number', example: 40.7128 }, lng: { type: 'number', example: -74.006 } } }, rider_capacity: { type: 'integer', default: 2, example: 2 } } },
      SupportRequest: { type: 'object', required: ['order_id', 'question'], properties: { order_id: { type: 'string', example: 'order-id' }, question: { type: 'string', example: 'Where is my order?' } } },
      PaymentWebhook: { type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string', example: 'payment-001' }, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number', example: 15 } } } } },
      Order: { type: 'object', required: ['id', 'status', 'total'], properties: { id: { type: 'string' }, status: { type: 'string' }, total: { type: 'number' }, payment_status: { type: 'string' } } }
    }
  },
  paths: {
    '/api/auth/register': { post: { summary: 'Register a user', requestBody: jsonBody('RegisterRequest'), responses: { 201: { description: 'Created' } } } },
    '/api/auth/login': { post: { summary: 'Login and receive a JWT', requestBody: jsonBody('LoginRequest', { email: 'demo@example.com', password: 'password123' }), responses: { 200: { description: 'JWT' } } } },
    '/api/eval/actors': { post: { summary: 'Create test riders, restaurants and customers', requestBody: jsonBody('EvalActorsRequest', { riders: 2, restaurants: 1, customers: 1, near: { lat: 40.7128, lng: -74.006 }, rider_capacity: 2 }), responses: { 200: { description: 'Test actors and JWT tokens' } } } },
    '/api/orders': { post: { security: [{ bearerAuth: [] }], summary: 'Create an order', parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' }, example: 'order-demo-001' }], requestBody: jsonBody('CreateOrderRequest'), responses: { 201: { description: 'Created' } } } },
    '/api/orders/{id}': { get: { security: [{ bearerAuth: [] }], summary: 'Get an order', parameters: [idParam()], responses: { 200: { description: 'Order', content: { 'application/json': { schema: ref('Order') } } } } } },
    '/api/orders/{id}/status': { post: { security: [{ bearerAuth: [] }], summary: 'Move an order through the state machine', parameters: [idParam()], requestBody: jsonBody('StatusRequest'), responses: { 200: { description: 'Updated order' } } } },
    '/api/orders/{id}/track': { get: { security: [{ bearerAuth: [] }], summary: 'SSE order tracking stream', parameters: [idParam()], responses: { 200: { description: 'text/event-stream' } } } },
    '/api/riders/{id}/location': { post: { security: [{ bearerAuth: [] }], summary: 'Record a rider GPS ping', parameters: [idParam()], requestBody: jsonBody('LocationRequest'), responses: { 200: { description: 'Location accepted' } } } },
    '/api/riders/{id}/offers': { get: { security: [{ bearerAuth: [] }], summary: 'List pending rider offers', parameters: [idParam()], responses: { 200: { description: 'Offers' } } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { security: [{ bearerAuth: [] }], summary: 'Accept a rider offer', parameters: [idParam(), idParam('offerId')], responses: { 200: { description: 'Accepted' } } } },
    '/api/payments/webhook': { post: { summary: 'Signed payment webhook', parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' }, example: 't=unix_seconds,v1=hex_hmac' }], requestBody: jsonBody('PaymentWebhook'), responses: { 200: { description: 'Processed' } } } },
    '/api/support/ask': { post: { security: [{ bearerAuth: [] }], summary: 'Grounded order support answer', requestBody: jsonBody('SupportRequest'), responses: { 200: { description: 'Answer' } } } }
  }
};
