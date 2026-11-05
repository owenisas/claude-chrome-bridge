import { readSecret } from './auth.mjs';

export function authHeaders() {
  const token = readSecret(process.env, 'CCB_TOKEN');
  return token ? { authorization: `Bearer ${token}` } : {};
}
