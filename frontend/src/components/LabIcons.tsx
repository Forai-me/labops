/** Navigation and SFTP icons powered by @react-symbols/icons (MIT) + lucide-react (ISC). */

import {
  FluentFiles,
  FluentGear,
  FluentSymbolConstructor,
  FluentSymbolInterface,
  FluentTerminal,
} from "@react-symbols/icons/fluent";
import { FolderOpen } from "@react-symbols/icons/folders";
import { FileIcon, FolderIcon } from "@react-symbols/icons/utils";
import { Boxes, MoreHorizontal, Server, SlidersHorizontal } from "lucide-react";
import { useTheme } from "../hooks/useTheme";

export interface LabIconProps {
  className?: string;
  active?: boolean;
}

/**
 * Shared SVG gradient definitions for both dark and light themes.
 * Always uses `gradientUnits="userSpaceOnUse"` so strictly horizontal/vertical lines
 * render reliably across Chrome, Firefox, and Safari for both 16x16 and 24x24 viewBoxes.
 */
export function LabIconDefs() {
  return (
    <svg
      width="0"
      height="0"
      aria-hidden="true"
      className="absolute pointer-events-none overflow-hidden"
    >
      <defs>
        {/* Dark theme gradients (bright cyan -> mint) */}
        <linearGradient
          id="labops-grad-16"
          gradientUnits="userSpaceOnUse"
          x1="1"
          y1="1"
          x2="15"
          y2="15"
        >
          <stop offset="0%" stopColor="#e0f7ff" />
          <stop offset="45%" stopColor="#00d2ff" />
          <stop offset="100%" stopColor="#00f59b" />
        </linearGradient>

        <linearGradient
          id="labops-grad-24"
          gradientUnits="userSpaceOnUse"
          x1="2"
          y1="2"
          x2="22"
          y2="22"
        >
          <stop offset="0%" stopColor="#e0f7ff" />
          <stop offset="45%" stopColor="#00d2ff" />
          <stop offset="100%" stopColor="#00f59b" />
        </linearGradient>

        {/* Light theme gradients (high-contrast ocean blue -> teal -> emerald) */}
        <linearGradient
          id="labops-grad-16-light"
          gradientUnits="userSpaceOnUse"
          x1="1"
          y1="1"
          x2="15"
          y2="15"
        >
          <stop offset="0%" stopColor="#0369a1" />
          <stop offset="50%" stopColor="#0891b2" />
          <stop offset="100%" stopColor="#059669" />
        </linearGradient>

        <linearGradient
          id="labops-grad-24-light"
          gradientUnits="userSpaceOnUse"
          x1="2"
          y1="2"
          x2="22"
          y2="22"
        >
          <stop offset="0%" stopColor="#0369a1" />
          <stop offset="50%" stopColor="#0891b2" />
          <stop offset="100%" stopColor="#059669" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function useNavIconStyle() {
  const { resolvedTheme } = useTheme();
  const isLight = resolvedTheme === "light";
  return {
    grad16: isLight ? "url(#labops-grad-16-light)" : "url(#labops-grad-16)",
    grad24: isLight ? "url(#labops-grad-24-light)" : "url(#labops-grad-24)",
    activeGlow: isLight
      ? "drop-shadow-[0_1px_2px_rgba(8,145,178,0.28)]"
      : "drop-shadow-[0_0_6px_rgba(34,211,238,0.45)]",
  };
}

function useFluentNavProps(className: string, active?: boolean) {
  const { grad16, activeGlow } = useNavIconStyle();
  return {
    fill: active ? grad16 : "currentColor",
    className: active ? `${className} ${activeGlow}` : className,
    "aria-hidden": true as const,
  };
}

function useLucideNavProps(className: string, active?: boolean) {
  const { grad24, activeGlow } = useNavIconStyle();
  return {
    stroke: active ? grad24 : "currentColor",
    strokeWidth: active ? 2.0 : 1.75,
    className: active ? `${className} ${activeGlow}` : className,
    "aria-hidden": true as const,
  };
}

/* ========================= Navigation Icons ========================= */

export function NodesIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <Server {...useLucideNavProps(className, active)} />;
}

export function FilesIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <FluentFiles {...useFluentNavProps(className, active)} />;
}

export function DockerIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <FluentSymbolConstructor {...useFluentNavProps(className, active)} />;
}

export function ProxmoxIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <Boxes {...useLucideNavProps(className, active)} />;
}

export function TerminalIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <FluentTerminal {...useFluentNavProps(className, active)} />;
}

export function GpioIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <FluentSymbolInterface {...useFluentNavProps(className, active)} />;
}

export function SystemIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <SlidersHorizontal {...useLucideNavProps(className, active)} />;
}

export function SettingsIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <FluentGear {...useFluentNavProps(className, active)} />;
}

export function MoreIcon({ className = "h-4 w-4", active }: LabIconProps) {
  return <MoreHorizontal {...useLucideNavProps(className, active)} />;
}

/* ========================= SFTP File & Folder Icons ========================= */

/**
 * Render VS Code Symbols file/folder icons from @react-symbols/icons (MIT license).
 * Automatically matches filenames, extensions, and specialized folder names.
 */
export function SftpItemIcon({
  name,
  isDir,
  isOpen = false,
  className = "h-4 w-4 shrink-0",
}: {
  name: string;
  isDir: boolean;
  isOpen?: boolean;
  className?: string;
}) {
  if (isDir) {
    return isOpen ? (
      <FolderOpen className={className} aria-hidden="true" />
    ) : (
      <FolderIcon folderName={name} className={className} aria-hidden="true" />
    );
  }

  return <FileIcon fileName={name} autoAssign className={className} aria-hidden="true" />;
}
