import Link from 'next/link';
import { SessionsClient } from './sessions-client';

export const metadata = { title: 'Sessions · Studio' };

export default function SessionsPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-14">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-2xl font-semibold text-white">Sessions</h1>
        <Link className="text-sm text-accent hover:underline" href="/">
          Back to rooms
        </Link>
      </div>
      <p className="mt-2 max-w-prose text-sm text-ink-400">
        Every recording you have hosted, with each person&rsquo;s segments placed on the session
        timeline. A person who crashed and rejoined has more than one segment; they are still one
        track, and the render script reassembles them as one.
      </p>
      <div className="mt-6">
        <SessionsClient />
      </div>
    </main>
  );
}
