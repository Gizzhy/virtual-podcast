import { CapabilityGate } from '@/components/capability-gate';
import { HomeClient } from './home-client';

export default function HomePage() {
  return (
    <CapabilityGate>
      <HomeClient />
    </CapabilityGate>
  );
}
