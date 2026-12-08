#!/usr/bin/env node
/**
 * Creates the first admin account. Admins cannot sign themselves up, so this prints one SQL
 * statement for you to run against your database:
 *
 *   node scripts/create-admin.mjs you@example.com 'AStrongPassword1' 'Your Name'
 *
 * then (local):   npx wrangler d1 execute build-os --local  --command "<the SQL it printed>"
 * or   (live):    npx wrangler d1 execute build-os --remote --command "<the SQL it printed>"
 *
 * The password is hashed here with PBKDF2-SHA256 (100,000 rounds), the same format the API checks.
 * The plain password is never stored or sent anywhere.
 */
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'

const [email, password, fullName = 'Platform Admin'] = process.argv.slice(2)

if (!email || !password) {
  console.error("Usage: node scripts/create-admin.mjs <email> '<password>' ['Full Name']")
  process.exit(1)
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('That does not look like an email address.')
  process.exit(1)
}
if (password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
  console.error('Use a password with at least 8 characters, including letters and numbers.')
  process.exit(1)
}

const salt = randomBytes(16)
const hash = pbkdf2Sync(password, salt, 100_000, 32, 'sha256')
const stored = `pbkdf2-sha256$100000$${salt.toString('base64')}$${hash.toString('base64')}`
const q = (value) => `'${String(value).replace(/'/g, "''")}'`

console.log(
  `INSERT INTO users (id, email, password_hash, full_name, role) VALUES (${q(randomUUID())}, ${q(email.toLowerCase())}, ${q(stored)}, ${q(fullName)}, 'admin');`,
)
