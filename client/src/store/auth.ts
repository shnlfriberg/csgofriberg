import { create } from 'zustand';
import { UserInfo } from '../types';
import { clearAllGameSessionStorage } from '../utils/sessionStorage';

interface AuthState {
  user: UserInfo | null;
  initialized: boolean;
  setUser: (user: UserInfo | null) => void;
  setInitialized: () => void;
}

export const useAuth = create<AuthState>((set, get) => ({
  user: null,
  initialized: false,
  setUser: (user) => {
    // Identity restoration on initial load keeps recoverable operations; an actual
    // account change invalidates the old session's unconfirmed writes.
    if (get().initialized && get().user?.id !== user?.id) {
      clearAllGameSessionStorage();
    }
    set({ user });
  },
  setInitialized: () => set({ initialized: true }),
}));
