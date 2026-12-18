const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const siteUsers = new Set(['pandhi', 'kothi123']);
const secret = process.env.FOREST_SESSION_SECRET || randomBytes(32);

function signature(value) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function issueForestSession(username) {
  const value = `${username}.${Date.now() + 7 * 86_400_000}`;
  return `${value}.${signature(value)}`;
}

function forestUser(token) {
  if (typeof token !== 'string' || token.length > 100) return null;
  const [username, expiry, given, extra] = token.split('.');
  if (extra !== undefined || !siteUsers.has(username) || !/^\d{13}$/.test(expiry) || Number(expiry) <= Date.now()) return null;
  const expected = Buffer.from(signature(`${username}.${expiry}`));
  const actual = Buffer.from(given || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? username : null;
}

function forestLogin(username, candidate) {
  if (!siteUsers.has(username) || typeof candidate !== 'string' || candidate.length > 200) return false;
  const production = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  const password = (process.env.FOREST_PASSWORD || process.env.SITE_PASSWORD || (production ? '' : 'puffage')).trim();
  if (!password || (production && password.toLowerCase() === 'puffage')) return false;
  const actual = Buffer.from(signature(candidate.toLowerCase().trim()));
  const expected = Buffer.from(signature(password.toLowerCase()));
  return timingSafeEqual(actual, expected);
}

module.exports = { issueForestSession, forestUser, forestLogin };
