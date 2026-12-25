import type { ImgHTMLAttributes } from "react";

export function OvOHead({ className = "", ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  return (
    <img
      src="/ovo-logo.png"
      alt="OvO"
      draggable={false}
      className={`select-none object-contain ${className}`}
      {...props}
    />
  );
}

export function OvOLogo({ size = 32, className = "" }: { size?: number; className?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <OvOHead className="h-full w-full" />
    </span>
  );
}
