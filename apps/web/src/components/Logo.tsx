import type { SVGProps } from "react";

export function OvOHead({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true" {...props}>
      <defs>
        <linearGradient id="ovo-head-grad" x1="10" y1="6" x2="38" y2="34" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2DD4BF" />
          <stop offset="1" stopColor="#0F766E" />
        </linearGradient>
      </defs>
      <path
        d="M24 5.5C14.6 5.5 8 12.2 8 21.2c0 4.4 1.4 8 3.9 10.7 2.6 2.9 6.8 4.4 12.1 4.4s9.5-1.5 12.1-4.4c2.5-2.7 3.9-6.3 3.9-10.7C40 12.2 33.4 5.5 24 5.5Z"
        fill="url(#ovo-head-grad)"
      />
      <path
        d="M12.5 31.5c-1.5 3.1-1.1 6 1.2 8.3M18 36.4c-.7 3.1.2 5.6 2.2 7.4M24 37.5c0 2.9.7 5.2 2 7M30 36.4c.7 3.1-.2 5.6-2.2 7.4M35.5 31.5c1.5 3.1 1.1 6-1.2 8.3"
        stroke="#14B8A6"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
      <circle cx="17.8" cy="20.5" r="4.2" fill="#ECEEF2" />
      <circle cx="30.2" cy="20.5" r="4.2" fill="#ECEEF2" />
      <circle cx="18.4" cy="21" r="1.9" fill="#0F1115" />
      <circle cx="29.6" cy="21" r="1.9" fill="#0F1115" />
      <circle cx="19.1" cy="20.2" r="0.7" fill="#ECEEF2" />
      <circle cx="30.3" cy="20.2" r="0.7" fill="#ECEEF2" />
      <path
        d="M20.8 27.2 24 30.2l3.2-3"
        stroke="#ECEEF2"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ellipse cx="13.6" cy="25.4" rx="2" ry="1.2" fill="#F9A8D4" opacity="0.55" />
      <ellipse cx="34.4" cy="25.4" rx="2" ry="1.2" fill="#F9A8D4" opacity="0.55" />
    </svg>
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
