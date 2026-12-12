'use client';

import type { ReactNode } from 'react';
import { useCapability } from '@/hooks/use-capability';
import { missingFirebaseEnv } from '@/lib/firebase/client';
import { Notice, Panel, Spinner } from './ui';

/**
 * Capability-based browser gate.
 *
 * Blocks only when something we actually need is missing (which is what rules
 * out Safari and Firefox), warns on untested Chromium browsers, and never
 * blocks on the browser's name.
 */
export function CapabilityGate({ children }: { children: ReactNode }) {
  const report = useCapability();

  if (!report) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner label="Checking your browser…" />
      </div>
    );
  }

  if (report.verdict === 'blocked') {
    const showChromeLink = report.blockReason !== 'platform';
    return (
      <div className="mx-auto flex min-h-screen max-w-xl items-center px-6">
        <Panel className="w-full space-y-4">
          <h1 className="text-xl font-semibold text-white">{report.headline}</h1>
          <p className="text-sm text-ink-400">{report.explanation}</p>

          {report.blockReason === 'platform' ? (
            <Notice tone="error" title="Detected">
              <p>{report.platform.label}</p>
              <p className="text-xs">
                On iPhone and iPad every browser, Chrome included, runs on Safari&rsquo;s engine, so
                switching browser there does not help.
              </p>
            </Notice>
          ) : null}

          {report.missing.length > 0 ? (
            <Notice tone="error" title="What is missing here">
              <ul className="list-disc space-y-1 pl-5">
                {report.missing.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </Notice>
          ) : null}

          {showChromeLink ? (
            <a
              className="inline-block text-sm font-semibold text-accent hover:underline"
              href="https://www.google.com/chrome/"
              target="_blank"
              rel="noreferrer"
            >
              Download Chrome &rarr;
            </a>
          ) : null}
        </Panel>
      </div>
    );
  }

  const missingEnv = missingFirebaseEnv();
  if (missingEnv.length > 0) {
    return (
      <div className="mx-auto flex min-h-screen max-w-xl items-center px-6">
        <Panel className="w-full space-y-4">
          <h1 className="text-xl font-semibold text-white">Not configured yet</h1>
          <p className="text-sm text-ink-400">
            Copy <code className="font-mono text-ink-200">.env.local.example</code> to{' '}
            <code className="font-mono text-ink-200">.env.local</code>, fill it in following the
            README, and restart the dev server.
          </p>
          <Notice tone="error" title="Missing environment variables">
            <ul className="list-disc space-y-1 pl-5 font-mono text-xs">
              {missingEnv.map((key) => (
                <li key={key}>{key}</li>
              ))}
            </ul>
          </Notice>
        </Panel>
      </div>
    );
  }

  return (
    <>
      {report.warnings.length > 0 ? (
        <div className="mx-auto max-w-5xl px-6 pt-6">
          <Notice tone="warn" title={`${report.brand.label} is untested`}>
            {report.warnings.map((item) => (
              <p key={item}>{item}</p>
            ))}
          </Notice>
        </div>
      ) : null}
      {children}
    </>
  );
}
