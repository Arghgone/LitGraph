"use client";

import { useEffect, useState } from "react";
import Velaris from "@/components/ui/velaris-background";
import ElmireBackground from "@/components/ui/elmire-background";

export default function ThemeShaderBackground() {
  const [isDark, setIsDark] = useState<boolean | null>(null);

  useEffect(() => {
    const read = () => setIsDark(document.documentElement.classList.contains("dark"));
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => mo.disconnect();
  }, []);

  if (isDark === null) return null;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-0 overflow-hidden ${
        isDark ? "bg-[#06060b]" : "bg-white"
      }`}
      aria-hidden
    >
      {isDark ? (
        <div className="h-full w-full opacity-[0.26]">
          <Velaris className="h-full w-full" height="100%" speed={0.45} grain={0.18} />
        </div>
      ) : (
        <ElmireBackground className="h-full w-full" />
      )}
    </div>
  );
}
