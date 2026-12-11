'use client';

import { useEffect, useState } from 'react';
import { checkCapabilities, type CapabilityReport } from '@/lib/capability';

/** Runs the gate on the client only; SSR has no navigator. */
export function useCapability(): CapabilityReport | null {
  const [report, setReport] = useState<CapabilityReport | null>(null);
  useEffect(() => {
    setReport(checkCapabilities());
  }, []);
  return report;
}
