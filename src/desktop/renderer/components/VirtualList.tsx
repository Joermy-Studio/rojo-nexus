import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function VirtualList<T>({
  items,
  rowHeight,
  render,
  rowKey,
  overscan = 10,
  className,
  empty,
}: {
  items: T[];
  rowHeight: number;
  render: (item: T, index: number) => ReactNode;
  rowKey: (item: T, index: number) => string | number;
  overscan?: number;
  className?: string;
  empty?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setHeight(el.clientHeight);
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const max = Math.max(0, items.length * rowHeight - el.clientHeight);
    if (el.scrollTop > max) {
      el.scrollTop = max;
      setScrollTop(max);
    }
  }, [items.length, rowHeight]);

  const total = items.length * rowHeight;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / rowHeight) + overscan);
  const slice = items.slice(start, end);

  return (
    <div ref={ref} className={`vlist ${className ?? ""}`} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      {items.length === 0 && empty ? (
        <div className="vlist-empty">{empty}</div>
      ) : (
        <div style={{ height: total, position: "relative" }}>
          <div style={{ position: "absolute", top: 0, left: 0, right: 0, transform: `translateY(${start * rowHeight}px)` }}>
            {slice.map((it, i) => (
              <div key={rowKey(it, start + i)} className="vlist-row" style={{ height: rowHeight }}>
                {render(it, start + i)}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
