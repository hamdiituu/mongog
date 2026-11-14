import { useEffect, useRef, useState } from 'react';

const MIN_HEIGHT = 120;
const RESIZER_SELECTOR = '[data-testid="document-panel-resizer"]';

/**
 * Drag-to-resize for the document panel under the table. The panel never
 * squeezes the table below `MIN_HEIGHT`; `relayoutKey` changes whenever a
 * sibling (banner, criteria, help) appears or disappears so the height is
 * clamped again.
 */
export function useDocumentPanelResize(relayoutKey: string) {
  const [panelHeight, setPanelHeight] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragCleanup = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanup.current?.();
  }, []);

  const maximumPanelHeight = () => {
    const container = containerRef.current;
    const region = regionRef.current;
    const panel = panelRef.current;
    if (!container || !region || !panel) return null;
    const containerHeight = container.getBoundingClientRect().height;
    const regionHeight = region.getBoundingClientRect().height;
    const height = panel.getBoundingClientRect().height;
    if (containerHeight <= 0 || regionHeight <= 0 || height <= 0) return null;

    const resizer = container.querySelector<HTMLElement>(RESIZER_SELECTOR);
    let fixedHeight = 0;
    for (const child of Array.from(container.children)) {
      if (child === region || child === panel || child === resizer) continue;
      const position = window.getComputedStyle(child).position;
      if (position === 'fixed' || position === 'absolute') continue;
      fixedHeight += child.getBoundingClientRect().height;
    }
    const resizerHeight = resizer?.getBoundingClientRect().height ?? 0;
    return Math.max(MIN_HEIGHT, Math.floor(containerHeight - fixedHeight - resizerHeight - MIN_HEIGHT));
  };

  useEffect(() => {
    if (panelHeight === null || typeof ResizeObserver === 'undefined') return undefined;
    const region = regionRef.current;
    const panel = panelRef.current;
    if (!region || !panel) return undefined;

    const clampPanel = () => {
      const maximum = maximumPanelHeight();
      if (maximum !== null) setPanelHeight((current) => (
        current === null || current <= maximum ? current : maximum
      ));
    };
    const observer = new ResizeObserver(clampPanel);
    observer.observe(region);
    observer.observe(panel);
    clampPanel();
    return () => observer.disconnect();
  }, [panelHeight, relayoutKey]);

  const beginPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const region = regionRef.current;
    const panel = panelRef.current;
    if (!region || !panel) return;

    const startY = event.clientY;
    const startPanelHeight = panel.getBoundingClientRect().height;
    const startRegionHeight = region.getBoundingClientRect().height;
    if (startPanelHeight <= 0 || startRegionHeight <= 0) return;
    const maximum = maximumPanelHeight() ?? Math.max(
      MIN_HEIGHT,
      startPanelHeight + startRegionHeight - MIN_HEIGHT,
    );

    dragCleanup.current?.();
    const onMove = (moveEvent: PointerEvent) => {
      const next = startPanelHeight + startY - moveEvent.clientY;
      setPanelHeight(Math.round(Math.max(MIN_HEIGHT, Math.min(maximum, next))));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (dragCleanup.current === cleanup) dragCleanup.current = null;
    };
    dragCleanup.current = cleanup;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup, { once: true });
    window.addEventListener('pointercancel', cleanup, { once: true });
    window.addEventListener('blur', cleanup, { once: true });
  };

  return {
    containerRef,
    regionRef,
    panelRef,
    panelHeight,
    resetPanelHeight: () => setPanelHeight(null),
    beginPanelResize,
  };
}
