'use client';

import type { ButtonHTMLAttributes, ReactNode, SelectHTMLAttributes } from 'react';

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-accent text-ink-950 hover:bg-accent/90 disabled:bg-accent-dim',
  secondary: 'bg-ink-700 text-ink-200 hover:bg-ink-600',
  danger: 'bg-rec text-white hover:bg-rec/90',
  ghost: 'bg-transparent text-ink-200 hover:bg-ink-800 border border-ink-700',
};

export function Button({
  variant = 'primary',
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Panel({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`rounded-xl border border-ink-700 bg-ink-900 p-5 ${className}`}>{children}</div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium tracking-wide text-ink-400 uppercase">
        {label}
      </span>
      {children}
      {hint ? <span className="block text-xs text-ink-400">{hint}</span> : null}
    </label>
  );
}

export function Select({
  className = '',
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={`w-full rounded-lg border border-ink-700 bg-ink-800 px-3 py-2 text-sm text-ink-200 focus:border-accent focus:outline-none ${className}`}
      {...rest}
    >
      {children}
    </select>
  );
}

export function TextInput({
  className = '',
  ...rest
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full rounded-lg border border-ink-700 bg-ink-800 px-3 py-2 text-sm text-ink-200 placeholder:text-ink-600 focus:border-accent focus:outline-none ${className}`}
      {...rest}
    />
  );
}

export function Notice({
  tone,
  title,
  children,
}: {
  tone: 'info' | 'warn' | 'error' | 'ok';
  title?: string;
  children: ReactNode;
}) {
  const tones: Record<typeof tone, string> = {
    info: 'border-ink-600 bg-ink-800 text-ink-200',
    warn: 'border-amber-700/60 bg-amber-950/40 text-amber-200',
    error: 'border-red-800/60 bg-red-950/40 text-red-200',
    ok: 'border-emerald-800/60 bg-emerald-950/40 text-emerald-200',
  };
  return (
    <div className={`rounded-lg border px-4 py-3 text-sm ${tones[tone]}`}>
      {title ? <p className="mb-1 font-semibold">{title}</p> : null}
      <div className="space-y-1">{children}</div>
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-ink-400">
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-600 border-t-accent" />
      {label}
    </span>
  );
}

export function StatRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1 text-sm">
      <span className="text-ink-400">{label}</span>
      <span className="font-mono text-xs text-ink-200">{value}</span>
    </div>
  );
}
