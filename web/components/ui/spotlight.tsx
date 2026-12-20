"use client";

import React from "react";
import { cn } from "@/lib/utils";

export function Spotlight({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed inset-0 -z-10 overflow-hidden",
        className
      )}
    >
      {/* Subtle architectural dot matrix */}
      <div
        className="absolute inset-0 opacity-[0.22]"
        style={{
          backgroundImage:
            "radial-gradient(rgba(255,255,255,0.28) 1px, transparent 1px)",
          backgroundSize: "24px 24px",
          maskImage:
            "radial-gradient(ellipse 75% 55% at 50% 0%, #000 35%, transparent 100%)",
        }}
      />
      {/* Top zenith ambient glow */}
      <div
        className="absolute -top-40 left-1/2 h-[540px] w-[920px] -translate-x-1/2 rounded-full blur-[130px]"
        style={{
          background:
            "radial-gradient(circle, rgba(16,185,129,0.16) 0%, rgba(56,189,248,0.08) 45%, transparent 72%)",
        }}
      />
    </div>
  );
}
