"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { cn } from "@/lib/utils";

interface MorphingTextProps {
  className?: string;
  texts: string[];
}

export const MorphingText: React.FC<MorphingTextProps> = ({ texts, className }) => {
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (texts.length <= 1) return;
    const iv = setInterval(() => {
      setIndex((i) => (i + 1) % texts.length);
    }, 2900);
    return () => clearInterval(iv);
  }, [texts.length]);

  const current = texts[index % Math.max(1, texts.length)] ?? "";

  return (
    <div
      className={cn(
        "relative mx-auto flex h-10 w-full max-w-xl items-center justify-center text-center font-sans text-2xl font-semibold leading-none tracking-tight sm:text-[28px]",
        className
      )}
    >
      <AnimatePresence mode="wait">
        <motion.span
          key={current}
          initial={{ opacity: 0, filter: "blur(8px)", y: 5 }}
          animate={{ opacity: 1, filter: "blur(0px)", y: 0 }}
          exit={{ opacity: 0, filter: "blur(8px)", y: -5 }}
          transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
          className="inline-block select-none whitespace-nowrap"
        >
          {current}
        </motion.span>
      </AnimatePresence>
    </div>
  );
};