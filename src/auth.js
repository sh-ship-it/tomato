import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { AppError } from './errors.js';
import { jwtSecret } from './config.js';

export function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name }, jwtSecret(), { expiresIn: '7d' });
}

function readToken(req, allowQueryToken) {
  const header = req.get('authorization') || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  if (!allowQueryToken) return '';
  const queryToken = req.query?.access_token || req.query?.token;
  return typeof queryToken === 'string' ? queryToken : '';
}

function authenticate({ roles, allowQueryToken }) {
  return async (req, res, next) => {
    try {
      const token = readToken(req, allowQueryToken);
      if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Bearer token required');
      const payload = jwt.verify(token, jwtSecret());
      const { rows } = await query('SELECT id, name, email, role FROM users WHERE id = $1', [payload.sub]);
      if (!rows[0]) throw new AppError(401, 'UNAUTHORIZED', 'User no longer exists');
      if (roles.length && !roles.includes(rows[0].role)) throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
      req.user = rows[0];
      next();
    } catch (error) {
      if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
        return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
      }
      next(error);
    }
  };
}

export function auth(...roles) {
  return authenticate({ roles, allowQueryToken: false });
}

export function authWithQueryToken(...roles) {
  return authenticate({ roles, allowQueryToken: true });
}

export async function createUser({ name, email, password, role, lat, lng }) {
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      'INSERT INTO users(id, name, email, password_hash, role) VALUES($1,$2,$3,$4,$5) RETURNING id, name, email, role',
      [id, name, email.toLowerCase(), passwordHash, role]
    );
    if (role === 'rider') await client.query('INSERT INTO riders(id) VALUES($1)', [id]);
    if (role === 'restaurant') {
      await client.query('INSERT INTO restaurants(id, lat, lng) VALUES($1,$2,$3)', [id, lat ?? null, lng ?? null]);
    }
    return rows[0];
  });
}
