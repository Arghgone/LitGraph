"use client";

import { useEffect, useState } from "react";
import Velaris from "@/components/ui/velaris-background";
import ElmireBackground from "@/components/ui/elmire-background";

// Blue -> Indigo -> Deep Obsidian palette (replacing neon green)
const DARK_OBSIDIAN_BLUE = ["#7aa2ff", "#3b52fe", "#14195e", "#04050c"];

// Zero-GPU static film grain overlay (replaces expensive per-frame shader grain)
const STATIC_GRAIN_SVG =
  "url(\"data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.5'/%3E%3C/svg%3E\")";

export default function ThemeShaderBackground() {
  const [isDark, setIsDark] = useState<boolean | null>(null);

  useEffect(() => {
    const read = () => setIsDark(document.documentElement.classList.contains("dark"));
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => mo.disconnect();
  }, []);

  if (isDark === null) {
    return (
      <div
        className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-[#f6f7ff] dark:bg-[#04050c]"
        aria-hidden
      />
    );
  }

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-0 overflow-hidden ${isDark ? "bg-[#04050c]" : "bg-[#f6f7ff]"}`}
      aria-hidden
    >
      {isDark ? (
        <>
          {/* Doubled speed (0.90) & doubled opacity (0.52) in Blue/Obsidian */}
          <div className="absolute inset-0 opacity-[0.52]">
            <Velaris bg="#04050c" className="h-full w-full" colors={DARK_OBSIDIAN_BLUE} height="100%" speed={0.9} />
          </div>
          <div className="absolute inset-0 bg-[#070918]/28 backdrop-blur-2xl" />
          <div
            className="absolute inset-0 opacity-[0.04] mix-blend-overlay"
            style={{ backgroundImage: STATIC_GRAIN_SVG, backgroundRepeat: "repeat" }}
          />
        </>
      ) : (
        <>
          <ElmireBackground className="h-full w-full" />
          <div className="absolute inset-0 bg-[#f6f7ff]/30 backdrop-blur-2xl" />
        </>
      )}
    </div>
  );
}
