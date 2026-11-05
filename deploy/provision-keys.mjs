#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const directory = process.argv[2];
if (!directory || process.argv.length !== 3) {
  console.error('Usage: node deploy/provision-keys.mjs <private-key-directory>');
  process.exit(2);
}
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const stat = fs.lstatSync(directory);
if (stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
  throw new Error('Key directory must be owned by the current user, private (0700), and not a symlink');
}
const targets = ['controller.key', 'browser.key'].map((name) => path.join(directory, name));
if (targets.some((file) => fs.existsSync(file))) throw new Error('Keys already exist; refusing to rotate or overwrite them');
const created = [];
try {
  for (const file of targets) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
    created.push(file);
  }
} catch (e) {
  for (const file of created) fs.unlinkSync(file);
  throw e;
}
console.log('Created two owner-only keys. No key values were printed.');
