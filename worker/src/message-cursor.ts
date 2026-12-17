import type { Env } from './types';

const MAX_BYTES = 512;
const DAY = 86_400_000;
const encoder = new TextEncoder();

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return encode(bytes) === value ? bytes : null;
}

// Bind each page to its database, page size and issuance day. A separate
// signing key allows rotation without rotating the Notion integration token.
export async function cursorSigner(env: Env, size: number) {
  if (!env.CURSOR_SIGNING_KEY || env.CURSOR_SIGNING_KEY.length < 32) {
    throw new Error('Message cursor signing key is not configured');
  }
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(env.CURSOR_SIGNING_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
  );
  const day = Math.floor(Date.now() / DAY);
  const data = (value: string) =>
    encoder.encode(['messages', env.NOTION_DATABASE_ID, size, value].join(':'));
  async function sign(value: string) {
    return encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, data(value))));
  }

  return {
    // Key rotation must invalidate cached first pages containing old tokens.
    cacheScope: await sign('cache.' + day),

    async issue(cursor: string): Promise<string> {
      const bytes = encoder.encode(cursor);
      if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Invalid upstream cursor');
      const payload = 'v1.' + day + '.' + encode(bytes);
      return payload + '.' + await sign(payload);
    },

    async read(token: string): Promise<string | null> {
      if (token.length > 768) return null;
      const parts = token.split('.');
      if (parts.length !== 4 || parts[0] !== 'v1') return null;
      const [, issued, value, mac] = parts;
      if (issued !== String(day) && issued !== String(day - 1)) return null;
      const signature = decode(mac);
      if (signature?.length !== 32) return null;
      const payload = parts.slice(0, 3).join('.');
      if (!(await crypto.subtle.verify('HMAC', key, signature, data(payload)))) return null;
      const bytes = decode(value);
      if (!bytes?.length || bytes.length > MAX_BYTES) return null;
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    },
  };
}
