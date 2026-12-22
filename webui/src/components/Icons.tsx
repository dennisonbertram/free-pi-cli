// Inline icon set (stroke-based, 1.6px) so the bundle needs no icon package.
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 16, children, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export const PlusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);

export const SearchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </Icon>
);

export const ArrowUpIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </Icon>
);

export const StopIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
  </Icon>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m6 9 6 6 6-6" />
  </Icon>
);

export const ChevronRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m9 6 6 6-6 6" />
  </Icon>
);

export const PencilIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 20h4l10-10-4-4L4 16v4Z" />
    <path d="m13.5 6.5 4 4" />
  </Icon>
);

export const TrashIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
  </Icon>
);

export const FolderIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h9A1.5 1.5 0 0 1 21 10v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V7.5Z" />
  </Icon>
);

export const SparkIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.9L12 18.5l-1.8-5.8L4.5 10.8 10.2 9 12 3.5Z" />
  </Icon>
);

export const TerminalIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="m7.5 10 2.5 2.5L7.5 15M13 15h4" />
  </Icon>
);

export const FileIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
    <path d="M14 3v5h5" />
  </Icon>
);

export const CheckIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m5 13 4.5 4.5L19 7" />
  </Icon>
);

export const CopyIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
  </Icon>
);

export const CloseIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m6 6 12 12M18 6 6 18" />
  </Icon>
);

export const ArrowLeftIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </Icon>
);

export const RefreshIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M20 11a8 8 0 1 0-2.3 5.7" />
    <path d="M20 5v6h-6" />
  </Icon>
);

export const PanelIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M15 4.5v15" />
  </Icon>
);

export const AlertIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 4.5 21 20H3L12 4.5Z" />
    <path d="M12 10v4M12 17h.01" />
  </Icon>
);

export const InfoIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11v5M12 8h.01" />
  </Icon>
);

export const BrainIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.5 4.5A3 3 0 0 0 6.6 8a3 3 0 0 0-1.1 5.2A3 3 0 0 0 8 18.5c.4 1.2 1.5 1.9 2.8 1.9h.7V4.5H9.5Z" />
    <path d="M14.5 4.5A3 3 0 0 1 17.4 8a3 3 0 0 1 1.1 5.2A3 3 0 0 1 16 18.5c-.4 1.2-1.5 1.9-2.8 1.9h-.7V4.5h2Z" />
  </Icon>
);

export const GlobeIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.2 2.3 3.3 5.2 3.3 8.5S14.2 18.2 12 20.5c-2.2-2.3-3.3-5.2-3.3-8.5S9.8 5.8 12 3.5Z" />
  </Icon>
);

// Official Freepi mark, fetched from https://freepi.ai/icon.svg. The same art
// ships as webui/logo.svg for the favicon — keep the two in sync.
export const SidebarIcon = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="3.2" y="4.6" width="17.6" height="14.8" rx="3" stroke="currentColor" strokeWidth="1.7" />
    <path d="M9.7 5v14" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

export const Logo = ({ size, className }: { size?: number; className?: string }) => (
  <svg
    className={className ? `logo ${className}` : "logo"}
    width={size}
    height={size}
    viewBox="0 0 512 512"
    role="img"
    aria-label="Freepi"
  >
    <rect width="512" height="512" rx="112" fill="#ffffff" />
    <path d="M216 245L204 379" fill="none" stroke="#F5A03C" strokeWidth="100" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M332 245V335Q332 383 372 383" fill="none" stroke="#F5A03C" strokeWidth="100" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M146 181H398" fill="none" stroke="#F5A03C" strokeWidth="148" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M184 217L172 351" fill="none" stroke="#3B82F6" strokeWidth="100" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M300 217V307Q300 355 340 355" fill="none" stroke="#3B82F6" strokeWidth="100" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M114 153H366" fill="none" stroke="#3B82F6" strokeWidth="148" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M182 121L220 153L182 185" fill="none" stroke="#ffffff" strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="260" y="115" width="40" height="76" rx="20" fill="#07152B" />
  </svg>
);

export function toolIcon(name: string) {
  switch (name) {
    case "bash":
    case "shell":
    case "powershell":
      return TerminalIcon;
    case "web_search":
    case "docs_lookup":
      return GlobeIcon;
    case "read":
    case "write":
    case "edit":
    case "ls":
    case "grep":
    case "find":
      return FileIcon;
    case "todo":
      return CheckIcon;
    default:
      return SparkIcon;
  }
}
