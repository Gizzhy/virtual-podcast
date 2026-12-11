import Link from 'next/link';
import { Notice, Panel } from '@/components/ui';

export default function SessionsPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-14">
      <h1 className="text-2xl font-semibold text-white">Sessions</h1>
      <div className="mt-6 space-y-4">
        <Panel>
          <Notice tone="info" title="Phase 4">
            The session list, per-track upload status and download links are built once recordings
            exist. Phase 1 only covers the live call.
          </Notice>
        </Panel>
        <Link className="text-sm text-accent hover:underline" href="/">
          Back to rooms
        </Link>
      </div>
    </main>
  );
}
