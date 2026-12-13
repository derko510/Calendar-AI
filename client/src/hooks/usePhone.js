import { useSyncExternalStore } from 'react';

const compact = window.matchMedia('(max-width: 639px)');
const subscribe = listener => {
  compact.addEventListener('change', listener);
  return () => compact.removeEventListener('change', listener);
};

export default function usePhone() {
  return useSyncExternalStore(subscribe, () => compact.matches);
}
