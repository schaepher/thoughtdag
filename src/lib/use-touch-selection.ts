import { useEffect } from 'react';

// Touch text selection (long-press + drag handles) fires selectionchange, not
// mouseup. Reuse the desktop selection handler after a short settle so the
// same Explore / Highlight bar appears on phones.
export function useTouchTextSelection(handler: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let lastTouch = 0;
    let timer: number | undefined;
    const onTouchStart = () => { lastTouch = Date.now(); };
    const onSelectionChange = () => {
      if (Date.now() - lastTouch > 2500) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(handler, 260);
    };
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [handler, enabled]);
}
