import Link from 'next/link';
import { SessionSettingsClient } from './settings-client';
import { TranscriptEditor } from './transcript-editor';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Render settings · Studio' };

export default async function SessionSettingsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <main className="mx-auto max-w-5xl px-6 py-14">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-2xl font-semibold text-white">Render settings</h1>
        <Link className="text-sm text-accent hover:underline" href="/sessions">
          Back to sessions
        </Link>
      </div>
      <p className="mt-2 max-w-prose text-sm text-ink-400">
        How this session&rsquo;s <code>final.mp4</code> gets put together. Saved on the session, so
        a re-render repeats it without anybody having to remember last time&rsquo;s command. The
        per-person tracks are unaffected by everything on this page — they are the editing masters
        and they stay raw.
      </p>
      <div className="mt-6">
        <SessionSettingsClient sessionId={id} />
      </div>
      <div className="mt-6">
        <TranscriptEditor sessionId={id} />
      </div>
    </main>
  );
}
