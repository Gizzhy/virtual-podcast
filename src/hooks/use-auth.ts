'use client';

import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { watchAuth, type AuthStatus } from '@/lib/auth';

export interface AuthState {
  readonly status: AuthStatus;
  readonly user: User | null;
  readonly isAnonymous: boolean;
}

export function useAuth(): AuthState {
  const [state, setState] = useState<AuthState>({
    status: 'loading',
    user: null,
    isAnonymous: false,
  });

  useEffect(() => {
    return watchAuth((user) => {
      setState({
        status: user ? 'signed-in' : 'signed-out',
        user,
        isAnonymous: user?.isAnonymous ?? false,
      });
    });
  }, []);

  return state;
}
