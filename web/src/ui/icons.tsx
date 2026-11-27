// Line icons drawn for this app (1.6px stroke on a 20px grid).
import type { JSX } from "preact";

type P = { size?: number } & JSX.SVGAttributes<SVGSVGElement>;

const svg = (d: JSX.Element, { size = 18, ...rest }: P) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    {...rest}
  >
    {d}
  </svg>
);

export const Check = (p: P) => svg(<path d="M4.5 10.5l3.5 3.5 7.5-8" />, p);
export const Cross = (p: P) => svg(<path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />, p);
export const Alert = (p: P) =>
  svg(
    <>
      <path d="M10 3.2l7.3 12.6H2.7L10 3.2z" />
      <path d="M10 8.2v3.6M10 14.2v.1" />
    </>,
    p,
  );
export const Info = (p: P) =>
  svg(
    <>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M10 9v4.6M10 6.4v.1" />
    </>,
    p,
  );
export const Usb = (p: P) =>
  svg(
    <>
      <path d="M10 2.8v12" />
      <path d="M8 4.8l2-2 2 2" />
      <path d="M10 12.2l-3.6-2.4V7.6" />
      <path d="M10 10.6l3.6-2V6.8" />
      <rect x="5.4" y="6" width="2" height="2" rx=".4" />
      <circle cx="13.6" cy="6.2" r="1" />
      <circle cx="10" cy="16" r="1.4" />
    </>,
    p,
  );
export const Download = (p: P) =>
  svg(
    <>
      <path d="M10 3v9.5M6.2 8.8L10 12.6l3.8-3.8" />
      <path d="M3.8 13.8v1.6c0 .6.5 1.1 1.1 1.1h10.2c.6 0 1.1-.5 1.1-1.1v-1.6" />
    </>,
    p,
  );
export const FileZip = (p: P) =>
  svg(
    <>
      <path d="M5.4 2.8h6.2l3 3v10.4c0 .6-.5 1-1 1H5.4c-.6 0-1-.4-1-1V3.8c0-.6.4-1 1-1z" />
      <path d="M11.4 2.8v3.2h3.2" />
      <path d="M8.2 5v1.4M8.2 8v1.4M8.2 11v1.6" />
    </>,
    p,
  );
export const Phone = (p: P) =>
  svg(
    <>
      <rect x="5.6" y="2.4" width="8.8" height="15.2" rx="1.8" />
      <path d="M9 15h2" />
    </>,
    p,
  );
export const Lock = (p: P) =>
  svg(
    <>
      <rect x="4.6" y="8.6" width="10.8" height="8" rx="1.4" />
      <path d="M7 8.6V6.4a3 3 0 016 0v2.2" />
    </>,
    p,
  );
export const Shield = (p: P) =>
  svg(
    <>
      <path d="M10 2.8l5.8 2.2v4.6c0 3.6-2.5 6.3-5.8 7.6-3.3-1.3-5.8-4-5.8-7.6V5L10 2.8z" />
      <path d="M7.4 10l1.8 1.8 3.6-3.8" />
    </>,
    p,
  );
export const Arrow = (p: P) => svg(<path d="M4 10h11.5M11 5.5l4.5 4.5-4.5 4.5" />, p);
export const Back = (p: P) => svg(<path d="M16 10H4.5M9 5.5L4.5 10 9 14.5" />, p);
export const Refresh = (p: P) =>
  svg(
    <>
      <path d="M15.6 8.4A5.8 5.8 0 005 6.2L3.6 7.8" />
      <path d="M3.6 3.8v4h4" />
      <path d="M4.4 11.6A5.8 5.8 0 0015 13.8l1.4-1.6" />
      <path d="M16.4 16.2v-4h-4" />
    </>,
    p,
  );
export const Trash = (p: P) =>
  svg(
    <>
      <path d="M3.8 5.6h12.4M8 5.6V4c0-.5.4-.9.9-.9h2.2c.5 0 .9.4.9.9v1.6" />
      <path d="M5.4 5.6l.7 10.3c0 .6.5 1 1.1 1h5.6c.6 0 1-.4 1.1-1l.7-10.3" />
    </>,
    p,
  );
export const Terminal = (p: P) =>
  svg(
    <>
      <rect x="2.8" y="3.6" width="14.4" height="12.8" rx="1.6" />
      <path d="M6 8l2.4 2L6 12M10.4 12.4h3.4" />
    </>,
    p,
  );
export const Upload = (p: P) =>
  svg(
    <>
      <path d="M10 13V3.6M6.2 7.4L10 3.6l3.8 3.8" />
      <path d="M3.8 13.8v1.6c0 .6.5 1.1 1.1 1.1h10.2c.6 0 1.1-.5 1.1-1.1v-1.6" />
    </>,
    p,
  );
export const Link = (p: P) =>
  svg(
    <>
      <path d="M8.6 11.4a3.2 3.2 0 004.6 0l2.4-2.4a3.2 3.2 0 00-4.6-4.6l-1 1" />
      <path d="M11.4 8.6a3.2 3.2 0 00-4.6 0L4.4 11a3.2 3.2 0 004.6 4.6l1-1" />
    </>,
    p,
  );
