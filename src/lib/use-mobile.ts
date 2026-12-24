import { useEffect, useState } from 'react';

/** Matches the CSS mobile breakpoint used by the responsive layout. */
export const MOBILE_QUERY = '(max-width: 767px)';

/** Reactive phone-width check (layout decisions that cannot live in CSS). */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(MOBILE_QUERY);
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return mobile;
}

/** Cap a "fly to card" zoom so a 520px card fits a phone viewport. */
export function phoneNodeZoom(zoom: number): number {
  if (typeof window === 'undefined' || !window.matchMedia(MOBILE_QUERY).matches) return zoom;
  return Math.min(zoom, Math.max(0.55, Math.min(1, (window.innerWidth - 32) / 520)));
}
