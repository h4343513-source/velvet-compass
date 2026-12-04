import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Bottom sheet: swipe-down from the grab handle, outside tap, Back/Escape close.
// Portalled to document.body: .gh-wrap carries backdrop-filter, which would
// make it the containing block for fixed descendants and pin the sheet to
// the (short) content box instead of the viewport.

// Bottom sheet: swipe-down from the grab handle, outside tap, Back/Escape close.
export function BottomSheet({ title, onClose, children, wide }) {
  const ref = useRef(null);
  const startY = useRef(null);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const onTouchStart = (e) => { startY.current = e.touches[0].clientY; };
  const onTouchEnd = (e) => {
    if (startY.current != null && e.changedTouches[0].clientY - startY.current > 60) onClose();
    startY.current = null;
  };

  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        className={`sheet${wide ? ' sheet-wide' : ''}`}
        role="dialog"
        onClick={(e) => e.stopPropagation()}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        <div className="sheet-grab" onClick={onClose} />
        {title && <h3 className="sheet-title">{title}</h3>}
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmSheet({ title, warning, confirmLabel, danger, onConfirm, onClose }) {
  return (
    <BottomSheet title={title} onClose={onClose}>
      <p className="sheet-text">{warning}</p>
      <div className="sheet-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </BottomSheet>
  );
}

// Simple picker sheet with a search box (used for .gitignore / license).
export function PickerSheet({ title, items, onPick, onClose, searchPlaceholder }) {
  const [q, setQ] = useState('');
  const filtered = items.filter((i) => i.toLowerCase().includes(q.toLowerCase()));
  return (
    <BottomSheet title={title} onClose={onClose}>
      <input
        className="input"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={searchPlaceholder || 'Search…'}
        autoFocus
      />
      <div className="pick-list">
        {filtered.map((item) => (
          <button key={item} className="pick-item" onClick={() => onPick(item)}>{item}</button>
        ))}
        {filtered.length === 0 && <p className="sheet-text">—</p>}
      </div>
    </BottomSheet>
  );
}
