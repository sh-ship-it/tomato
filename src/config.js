import crypto from 'node:crypto';

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function jwtSecret() {
  return requireEnv('JWT_SECRET');
}

export function paymentWebhookSecret() {
  return requireEnv('PAYMENT_WEBHOOK_SECRET');
}

export function assertRuntimeSecrets() {
  jwtSecret();
  paymentWebhookSecret();
}

export function secretsEqual(supplied, expected) {
  const left = Buffer.from(String(supplied));
  const right = Buffer.from(String(expected));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
