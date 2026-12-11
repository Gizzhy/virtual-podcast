'use client';

import { useCallback, useEffect, useState } from 'react';
import { listDevices, type DeviceList } from '@/lib/media/capture';

const EMPTY: DeviceList = { cameras: [], microphones: [], speakers: [] };

/**
 * Device list that refreshes on devicechange. Labels only appear after
 * permission has been granted, so call refresh() again after getUserMedia.
 */
export function useDevices(enabled: boolean): {
  devices: DeviceList;
  refresh: () => Promise<void>;
} {
  const [devices, setDevices] = useState<DeviceList>(EMPTY);

  const refresh = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      setDevices(await listDevices());
    } catch (error) {
      console.warn('[devices] enumeration failed', error);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const handler = () => void refresh();
    navigator.mediaDevices?.addEventListener('devicechange', handler);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', handler);
  }, [enabled, refresh]);

  return { devices, refresh };
}
