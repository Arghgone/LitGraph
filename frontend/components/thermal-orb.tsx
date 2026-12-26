"use client";

import React from "react";
import { OrbLoader } from "@/components/ui/orb-loader";

export interface ThermalOrbProps {
  size?: number;
  active?: boolean;
  speed?: number;
  className?: string;
}

export function ThermalOrb({ size = 28, active = false, speed, className = "" }: ThermalOrbProps) {
  return (
    <OrbLoader
      size={size}
      speed={speed ?? (active ? 1.35 : 0.48)}
      fps={active ? 42 : 18}
      label="LitGraph status"
      className={`pointer-events-none shrink-0 select-none ${className}`}
    />
  );
}

export interface LitgraphBrandMarkProps {
  size?: number;
  className?: string;
}

export function LitgraphBrandMark({ size = 26, className = "" }: LitgraphBrandMarkProps) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none inline-flex shrink-0 select-none items-center justify-center rounded-full ${className}`}
      style={{
        width: size,
        height: size,
        background:
          "radial-gradient(circle at 34% 30%, #f8f7ff 0%, #c5cbff 22%, #6366f1 56%, #2b2a8f 82%, #0e0c24 100%)",
        boxShadow:
          "0 0 0 1px rgba(190, 196, 255, 0.32), 0 0 14px rgba(99, 102, 241, 0.42), inset 0 1px 4px rgba(255, 255, 255, 0.55)",
      }}
    >
      <span
        className="rounded-full"
        style={{
          width: Math.max(6, Math.round(size * 0.36)),
          height: Math.max(6, Math.round(size * 0.36)),
          background:
            "radial-gradient(circle at 40% 35%, rgba(255, 255, 255, 0.95) 0%, rgba(206, 223, 252, 0.65) 45%, rgba(99, 102, 241, 0) 100%)",
        }}
      />
    </span>
  );
}

export default ThermalOrb;