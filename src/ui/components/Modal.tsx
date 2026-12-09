import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface Props {
  label: string;
  onClose?: () => void;
  children: ReactNode;
  className?: string;
  /** Show the corner close button (Esc and backdrop clicks are handled by the app). */
  closable?: boolean;
  backdrop?: 'dim' | 'blur' | 'clear';
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ label, onClose, children, className = '', closable = true, backdrop = 'dim' }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const target = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el;
    target?.focus();
    return () => previous?.focus?.();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !ref.current) return;
    const items = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className={`overlay overlay--${backdrop}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && closable) onClose?.();
      }}
    >
      <div className={`modal ${className}`} role="dialog" aria-modal="true" aria-label={label} ref={ref} onKeyDown={onKeyDown} tabIndex={-1}>
        {closable && onClose && (
          <button className="modal__close icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        )}
        {children}
      </div>
    </div>
  );
}
