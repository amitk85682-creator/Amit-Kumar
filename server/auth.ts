import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { loadWorkspace, saveWorkspace } from './store.ts';

const COOKIE_NAME = 'flimfybox_session';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

// Lightweight in-memory login attempt limiter (protects public Render login endpoint)
const failedAttempts = new Map<string, { count: number; resetAt: number }>();
const MAX_LOGIN_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

function getSessionSigningSecret(): string {
  const envSecret =
    (process.env.SESSION_SECRET || '').trim() ||
    (process.env.DASHBOARD_PASSWORD || '').trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(`flimfybox-session:${envSecret}`).digest('hex');
  }
  const state = loadWorkspace();
  if (state.authPasswordHash) {
    return crypto.createHash('sha256').update(`flimfybox-session:${state.authPasswordHash}`).digest('hex');
  }
  return EPHEMERAL_FALLBACK_SECRET;
}

export function getEnvDashboardPassword(): string {
  return (process.env.DASHBOARD_PASSWORD || '').trim();
}

export function getAuthMode(): {
  source: 'env' | 'claimed' | 'unconfigured';
  needsSetup: boolean;
} {
  if (getEnvDashboardPassword().length > 0) {
    return { source: 'env', needsSetup: false };
  }
  const state = loadWorkspace();
  if (state.authPasswordHash && state.authPasswordHash.includes(':')) {
    return { source: 'claimed', needsSetup: false };
  }
  return { source: 'unconfigured', needsSetup: true };
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPasswordScrypt(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyConstantTimeString(input: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function verifyDashboardPassword(candidate: string): boolean {
  const clean = String(candidate || '');
  if (!clean) return false;

  // Configured DASHBOARD_PASSWORD env secret ALWAYS takes precedence
  const envPass = getEnvDashboardPassword();
  if (envPass) {
    return verifyConstantTimeString(clean, envPass);
  }

  const state = loadWorkspace();
  if (state.authPasswordHash) {
    return verifyPasswordScrypt(clean, state.authPasswordHash);
  }
  return false;
}

export function claimFirstRunDashboardPassword(newPassword: string): { ok: boolean; error?: string } {
  const mode = getAuthMode();
  if (!mode.needsSetup) {
    return { ok: false, error: 'Dashboard password is already configured.' };
  }
  const clean = String(newPassword || '').trim();
  if (clean.length < 6 || clean.length > 128) {
    return { ok: false, error: 'Password must be between 6 and 128 characters.' };
  }
  const state = loadWorkspace();
  if (state.authPasswordHash) {
    return { ok: false, error: 'Dashboard password is already configured.' };
  }
  state.authPasswordHash = hashPasswordScrypt(clean);
  saveWorkspace(state);
  return { ok: true };
}

function signSessionToken(): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = Buffer.from(JSON.stringify({ role: 'admin', exp, nonce })).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.', 2);
  if (!payload || !sig) return false;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
      role?: string;
      exp?: number;
    };
    if (parsed.role !== 'admin') return false;
    if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function isSecureRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return req.secure || forwardedProto === 'https';
}

export function setSessionCookie(req: Request, res: Response): void {
  const token = signSessionToken();
  const secure = isSecureRequest(req);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (secure) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'Max-Age=0'];
  if (secure) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function isRequestAuthenticated(req: Request): boolean {
  const cookies = parseCookieHeader(req.headers.cookie);
  return verifySessionToken(cookies[COOKIE_NAME]);
}

function passesCsrfCheck(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  // Custom header sent by Dashboard fetch helper blocks cross-site HTML form CSRF
  if (String(req.headers['x-requested-with'] || '').toLowerCase() === 'flimfybox-dashboard') {
    return true;
  }

  // Otherwise require same-origin match against X-Forwarded-Host / Host
  const origin = String(req.headers.origin || '').trim();
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!origin) return true; // Non-browser clients (e.g. curl with cookie jar) have no Origin header
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

export function checkLoginRateLimit(req: Request): { allowed: boolean; retryAfterSec?: number } {
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

export function recordLoginFailure(req: Request): void {
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    failedAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function clearLoginFailures(req: Request): void {
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  failedAttempts.delete(ip);
}

/**
 * Protects all /api/* endpoints except /api/health (for UptimeRobot) and /api/auth/* (login/setup).
 */
export function requireDashboardAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/health' || req.path.startsWith('/auth/')) {
    next();
    return;
  }

  if (!isRequestAuthenticated(req)) {
    const authMode = getAuthMode();
    res.status(401).json({
      error: authMode.needsSetup
        ? 'Dashboard password setup required.'
        : 'Dashboard locked. Please sign in with DASHBOARD_PASSWORD.',
      authRequired: true,
      needsSetup: authMode.needsSetup,
    });
    return;
  }

  if (!passesCsrfCheck(req)) {
    res.status(403).json({ error: 'Cross-site write request blocked.' });
    return;
  }

  next();
}
