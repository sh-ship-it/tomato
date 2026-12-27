export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Delivery API', version: '1.0.0', description: 'Order, dispatch, rider location, payment and live tracking API.' },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
      Order: { type: 'object', required: ['id', 'status', 'total'], properties: { id: { type: 'string' }, status: { type: 'string' }, total: { type: 'number' }, payment_status: { type: 'string' } } }
    }
  },
  paths: {
    '/api/auth/register': { post: { summary: 'Register a user', requestBody: { required: true }, responses: { 201: { description: 'Created' } } } },
    '/api/auth/login': { post: { summary: 'Login and receive a JWT', responses: { 200: { description: 'JWT' } } } },
    '/api/restaurants/{id}': { get: { security: [{ bearerAuth: [] }], summary: 'Get a restaurant profile and location', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Restaurant' } } } },
    '/api/restaurants/{id}/location': { post: { security: [{ bearerAuth: [] }], summary: 'Set a restaurant pickup location', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Location saved' } } } },
    '/api/orders': {
      get: { security: [{ bearerAuth: [] }], summary: 'List orders visible to the caller', responses: { 200: { description: 'Orders' } } },
      post: { security: [{ bearerAuth: [] }], summary: 'Create an order (requires Idempotency-Key, delivery_lat, and delivery_lng)', responses: { 201: { description: 'Created' } } }
    },
    '/api/orders/{id}': { get: { security: [{ bearerAuth: [] }], summary: 'Get an order', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } } } } },
    '/api/orders/{id}/status': { post: { security: [{ bearerAuth: [] }], summary: 'Move an order through the state machine', responses: { 200: { description: 'Updated order' } } } },
    '/api/orders/{id}/track': { get: { security: [{ bearerAuth: [] }], summary: 'SSE order tracking stream; EventSource clients may pass access_token as a query parameter', responses: { 200: { description: 'text/event-stream' } } } },
    '/api/riders/{id}/location': { post: { security: [{ bearerAuth: [] }], summary: 'Record a rider GPS ping', responses: { 200: { description: 'Location accepted' } } } },
    '/api/riders/{id}/status': { post: { security: [{ bearerAuth: [] }], summary: 'Set rider online/offline status or capacity', responses: { 200: { description: 'Rider updated' } } } },
    '/api/riders/{id}/offers': { get: { security: [{ bearerAuth: [] }], summary: 'List pending rider offers', responses: { 200: { description: 'Offers' } } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { security: [{ bearerAuth: [] }], summary: 'Accept a rider offer', responses: { 200: { description: 'Accepted' } } } },
    '/api/riders/{id}/offers/{offerId}/decline': { post: { security: [{ bearerAuth: [] }], summary: 'Decline a rider offer', responses: { 200: { description: 'Declined' } } } },
    '/api/payments/webhook': { post: { summary: 'Signed payment webhook; data.amount is required', responses: { 200: { description: 'Processed' } } } },
    '/api/support/ask': { post: { security: [{ bearerAuth: [] }], summary: 'Grounded order support answer', responses: { 200: { description: 'Answer' } } } }
  }
};
