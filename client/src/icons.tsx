import type { ReactNode, SVGProps } from 'react';

type P = Omit<SVGProps<SVGSVGElement>, 'fill'> & { size?: number; solid?: boolean };

const make = (body: ReactNode) =>
  function Icon({ size = 24, solid, ...rest }: P) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={solid ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...rest}
      >
        {body}
      </svg>
    );
  };

export const IconMap = make(
  <>
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 1 1 13 0c0 5.4-6.5 11-6.5 11Z" />
    <circle cx="12" cy="10" r="2.3" fill="var(--icon-hole, #fff)" />
  </>,
);
export const IconChat = make(<path d="M4.5 5.5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5v-3.5h-2A1.5 1.5 0 0 1 3 16V7a1.5 1.5 0 0 1 1.5-1.5Z" />);
export const IconFriends = make(
  <>
    <circle cx="9" cy="8.5" r="3.3" />
    <path d="M2.8 19.5c.5-3.3 3-5.2 6.2-5.2s5.7 1.9 6.2 5.2Z" />
    <path d="M16 5.4a3.3 3.3 0 0 1 0 6.2M18 14.7c1.8.7 3 2.3 3.3 4.8" fill="none" />
  </>,
);
export const IconMe = make(
  <>
    <circle cx="12" cy="8" r="3.8" />
    <path d="M4.5 20.5c.7-4 3.7-6.2 7.5-6.2s6.8 2.2 7.5 6.2Z" />
  </>,
);
export const IconSearch = make(
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </>,
);
export const IconPlus = make(<path d="M12 5v14M5 12h14" />);
export const IconMinus = make(<path d="M5 12h14" />);
export const IconLocate = make(
  <>
    <circle cx="12" cy="12" r="6.5" />
    <circle cx="12" cy="12" r="2" fill="currentColor" />
    <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" />
  </>,
);
export const IconPhone = make(
  <path d="M6.6 3.5h2.8l1.4 4.2-2 1.5a12 12 0 0 0 6 6l1.5-2 4.2 1.4v2.8a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2Z" />,
);
export const IconVideo = make(
  <>
    <rect x="2.5" y="6.5" width="12.5" height="11" rx="2.5" />
    <path d="m15 10.5 6.5-3.5v10L15 13.5Z" />
  </>,
);
export const IconVideoOff = make(
  <>
    <path d="M15 13.5 21.5 17V7L15 10.5M10 6.5h2.5a2.5 2.5 0 0 1 2.5 2.5v3M15 15a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 15V9A2.5 2.5 0 0 1 5 6.5" />
    <path d="m3 3 18 18" />
  </>,
);
export const IconMic = make(
  <>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </>,
);
export const IconMicOff = make(
  <>
    <path d="M15 9.5V6a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 4.6 2.5M5.5 11a6.5 6.5 0 0 0 10.3 5.3M18.5 11a6.5 6.5 0 0 1-.4 2.2M12 17.5V21" />
    <path d="m3 3 18 18" />
  </>,
);
export const IconHangup = make(
  <path d="M3 13.5c0-1 .3-2 1-2.7C6 9 8.8 8 12 8s6 1 8 2.8c.7.7 1 1.7 1 2.7v1.3a1 1 0 0 1-1.3 1l-3-.9a1 1 0 0 1-.7-1v-1.7a11 11 0 0 0-8 0v1.7a1 1 0 0 1-.7 1l-3 .9a1 1 0 0 1-1.3-1Z" />,
);
export const IconSend = make(<path d="M4 12 20 4.5 14.5 20l-3-6.5Z M11.5 13.5 20 4.5" />);
export const IconBack = make(<path d="M15 5l-7 7 7 7" />);
export const IconMore = make(
  <>
    <circle cx="5" cy="12" r="1.3" fill="currentColor" />
    <circle cx="12" cy="12" r="1.3" fill="currentColor" />
    <circle cx="19" cy="12" r="1.3" fill="currentColor" />
  </>,
);
export const IconClose = make(<path d="m6 6 12 12M18 6 6 18" />);
export const IconCamera = make(
  <>
    <path d="M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
    <circle cx="12" cy="13.5" r="3.5" />
  </>,
);
export const IconLock = make(
  <>
    <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
    <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
  </>,
);
export const IconUserPlus = make(
  <>
    <circle cx="10" cy="8.5" r="3.5" />
    <path d="M3 20c.6-3.6 3.4-5.5 7-5.5 1.3 0 2.5.3 3.6.8M18 14v6M15 17h6" />
  </>,
);
export const IconClock = make(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>,
);
export const IconImage = make(
  <>
    <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m5 17.5 4.5-4.2 3.2 2.8 2.6-2.3 3.7 3.7" fill="none" />
  </>,
);
export const IconSmile = make(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M8.6 14.2c.8 1.2 2 1.8 3.4 1.8s2.6-.6 3.4-1.8M9.2 10h.01M14.8 10h.01" fill="none" />
  </>,
);
export const IconFlag = make(<path d="M5.5 21V4.5h10.2l-1.6 3.6 1.6 3.6H5.5" />);
export const IconShield = make(
  <>
    <path d="M12 3.2 5 5.8v5.4c0 4.3 2.9 7.6 7 9.6 4.1-2 7-5.3 7-9.6V5.8Z" />
    <path d="m9.2 12 2 2 3.6-3.8" fill="none" />
  </>,
);
export const IconChevron = make(<path d="m9.5 6 6 6-6 6" fill="none" />);
