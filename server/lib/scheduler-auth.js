import { createHash, timingSafeEqual } from 'node:crypto';

const MIN_SECRET_LENGTH = 32;
const digest = (value) => createHash('sha256').update(value).digest();

// Protects endpoints meant only for the scheduler. This is not user sign-in.
// Fails closed: without a long enough secret on the server, nobody gets in.
export function requireSchedulerSecret(secret) {
  const expected = typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH ? digest(`Bearer ${secret}`) : null;
  return (req, res, next) => {
    if (!expected) return res.status(503).json({ error: 'The summary endpoint is disabled' });
    // Comparing fixed-length hashes in constant time gives away nothing about the secret.
    if (!timingSafeEqual(digest(req.get('authorization') ?? ''), expected)) {
      return res.status(401).json({ error: 'Not authorised' });
    }
    next();
  };
}
