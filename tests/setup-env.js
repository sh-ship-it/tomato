process.env.NODE_ENV = 'test';
process.env.JWT_SECRET ||= 'test-jwt-secret-value';
process.env.PAYMENT_WEBHOOK_SECRET ||= 'test-webhook-secret-value';
process.env.ENABLE_EVAL_ACTORS ||= 'true';
process.env.EVAL_ACTORS_SECRET ||= 'test-eval-secret';
process.env.DATABASE_URL ||= 'postgresql://tomato:tomato@localhost:5432/tomato';
process.env.DISPATCH_RADIUS_KM ||= '8';
