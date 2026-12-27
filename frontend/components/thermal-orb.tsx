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

export default ThermalOrb;