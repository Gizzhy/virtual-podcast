import { CapabilityGate } from '@/components/capability-gate';
import { RoomClient } from './room-client';

export const dynamic = 'force-dynamic';

export default async function RoomPage({ params }: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await params;
  return (
    <CapabilityGate>
      <RoomClient roomId={roomId} />
    </CapabilityGate>
  );
}
