import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, X } from "lucide-react";
import { cn, Button } from "./ui-core";

export * from "./ui-core";

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  maxWidth = "max-w-md",
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  maxWidth?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4" style={{ right: "var(--ovo-browser-width, 0px)" }}>
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          "animate-fade-up relative w-full rounded-2xl border border-border bg-surface shadow-2xl shadow-black/40",
          maxWidth,
        )}
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-4 pb-3">
          <div>
            {title ? <h2 className="text-base font-semibold text-text">{title}</h2> : null}
            {description ? (
              <p className="mt-1 text-sm leading-relaxed text-muted">{description}</p>
            ) : null}
          </div>
          <Button variant="ghost" size="iconSm" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </Button>
        </div>
        {children ? <div className="px-5 pb-4">{children}</div> : null}
        {footer ? (
          <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

export function CollapsibleSection({
  title,
  description,
  icon,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  actions,
  children,
  className,
  contentClassName,
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  return (
    <div className={cn("overflow-hidden rounded-xl border border-border bg-surface", className)}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen(!isOpen)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface2/40"
          aria-expanded={isOpen}
        >
          {icon ? <span className="shrink-0 text-accent">{icon}</span> : null}
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-text">{title}</span>
            {description ? (
              <span className="mt-0.5 block text-xs leading-relaxed text-muted">{description}</span>
            ) : null}
          </span>
          <ChevronDown
            className={cn(
              "h-4 w-4 shrink-0 text-faint transition-transform duration-200",
              isOpen && "rotate-180",
            )}
          />
        </button>
        {actions ? <div className="flex shrink-0 items-center gap-1.5 pr-3">{actions}</div> : null}
      </div>
      {isOpen ? (
        <div className={cn("border-t border-border px-4 py-4", contentClassName)}>{children}</div>
      ) : null}
    </div>
  );
}

export function Tabs({
  items,
  value,
  onChange,
  className,
}: {
  items: Array<{ id: string; label: string; icon?: ReactNode; badge?: ReactNode }>;
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const tab = selected.current;
    const bar = tab?.parentElement;
    if (!bar || !tab || bar.clientWidth >= bar.scrollWidth) return;
    const { left, right } = tab.getBoundingClientRect();
    const box = bar.getBoundingClientRect();
    if (left < box.left || right > box.right) bar.scrollLeft += (left + right - box.left - box.right) / 2;
  }, [value]);
  return (
    <div
      className={cn(
        "no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-border",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={active ? selected : undefined}
            aria-current={active ? "page" : undefined}
            type="button"
            onClick={() => onChange(item.id)}
            className={cn(
              "relative inline-flex shrink-0 cursor-pointer items-center gap-2 px-3.5 py-2.5 text-sm font-medium transition-colors",
              active ? "text-text" : "text-muted hover:text-text",
            )}
          >
            {item.icon}
            {item.label}
            {item.badge}
            {active ? (
              <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  className,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-start justify-between gap-4", className)}>
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight text-text">{title}</h1>
        {subtitle ? (
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">{subtitle}</p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-surface/40 px-6 py-10 text-center",
        className,
      )}
    >
      {icon ? <div className="mb-3 text-faint">{icon}</div> : null}
      <p className="text-sm font-medium text-text">{title}</p>
      {description ? <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">{description}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

function isSafeAvatarSrc(src?: string | null): src is string {
  if (!src) return false;
  const trimmed = src.trim();
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith("/api/avatars/");
}

export function Avatar({
  src,
  name,
  email,
  size = "md",
  className,
}: {
  src?: string | null;
  name?: string | null;
  email?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  const source = (name || email || "O").trim();
  const parts = source.split(/\s+/).filter(Boolean);
  const label =
    parts.length >= 2
      ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`
      : source.slice(0, 2);
  const sizes = {
    sm: "h-7 w-7 text-[10px]",
    md: "h-8 w-8 text-xs",
    lg: "h-12 w-12 text-sm",
  } as const;
  const showImage = isSafeAvatarSrc(src) && !failed;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-accent/20 bg-accent/12 font-semibold tracking-wide text-accent uppercase",
        sizes[size],
        className,
      )}
    >
      {showImage ? (
        <img
          src={src}
          alt={name || email || ""}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        label
      )}
    </span>
  );
}
