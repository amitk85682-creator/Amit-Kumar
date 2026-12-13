import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../utils/apiFetch';

interface DashboardAuthGateProps {
  needsSetup: boolean;
  onAuthenticated: () => void;
}

export function DashboardAuthGate({ needsSetup, onAuthenticated }: DashboardAuthGateProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsSetup) {
      if (password.trim().length < 6) {
        setError('Use at least 6 characters for your dashboard password.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your dashboard password to continue.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || 'Authentication failed.');
        return;
      }
      setPassword('');
      setConfirmPassword('');
      onAuthenticated();
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#FAFAFA] px-5 py-12 text-[#09090B]">
      <div className="w-full max-w-[400px] rounded-2xl border border-zinc-200 bg-white p-8 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-950 text-white">
            {needsSetup ? <ShieldCheck className="h-5 w-5 text-rose-400" /> : <Lock className="h-5 w-5 text-rose-400" />}
          </div>
          <div>
            <p className="font-display text-base font-bold tracking-tight text-zinc-950">FlimfyBox Control Desk</p>
            <p className="text-xs text-zinc-500">
              {needsSetup ? 'First-Run Admin Password Setup' : 'Protected 24/7 Autonomous Console'}
            </p>
          </div>
        </div>

        <p className="mt-5 text-xs leading-relaxed text-zinc-600">
          {needsSetup
            ? 'Set an admin password to lock your public Render dashboard. Setting DASHBOARD_PASSWORD in Render Environment Variables always overrides this.'
            : 'Enter your dashboard password to manage schedules, autopilot mode, and live Telegram operations.'}
        </p>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label htmlFor="dashboard-password" className="block text-xs font-medium text-zinc-700">
              {needsSetup ? 'Create Dashboard Password' : 'Dashboard Password'}
            </label>
            <div className="relative mt-1.5">
              <input
                id="dashboard-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete={needsSetup ? 'new-password' : 'current-password'}
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={needsSetup ? 'Minimum 6 characters' : 'Enter password'}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 pr-10 text-sm text-zinc-950 outline-none transition-colors focus:border-zinc-950"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-zinc-400 hover:text-zinc-700 cursor-pointer"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {needsSetup && (
            <div>
              <label htmlFor="dashboard-password-confirm" className="block text-xs font-medium text-zinc-700">
                Confirm Password
              </label>
              <input
                id="dashboard-password-confirm"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password"
                className="mt-1.5 w-full rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-950 outline-none transition-colors focus:border-zinc-950"
              />
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-zinc-950 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 cursor-pointer"
          >
            {submitting
              ? needsSetup
                ? 'Saving Password...'
                : 'Unlocking...'
              : needsSetup
                ? 'Save Password & Unlock'
                : 'Unlock Dashboard'}
          </button>
        </form>
      </div>
    </div>
  );
}
