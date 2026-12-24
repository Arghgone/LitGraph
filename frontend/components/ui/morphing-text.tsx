"use client";

import { useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

const morphTime = 1.4;
const cooldownTime = 0.9;

const useMorphingText = (texts: string[]) => {
  const textIndexRef = useRef(0);
  const morphRef = useRef(0);
  const cooldownRef = useRef(0);
  const timeRef = useRef(new Date());

  const text1Ref = useRef<HTMLSpanElement>(null);
  const text2Ref = useRef<HTMLSpanElement>(null);

  const setStyles = useCallback(
    (fraction: number) => {
      const [current1, current2] = [text1Ref.current, text2Ref.current];
      if (!current1 || !current2) return;

      const safeFrac = Math.max(0.001, fraction);
      const safeInv = Math.max(0.001, 1 - fraction);

      current2.style.filter = `blur(${Math.min(6 / safeFrac - 6, 40)}px)`;
      current2.style.opacity = `${Math.pow(fraction, 0.45) * 100}%`;

      current1.style.filter = `blur(${Math.min(6 / safeInv - 6, 40)}px)`;
      current1.style.opacity = `${Math.pow(1 - fraction, 0.45) * 100}%`;

      current1.textContent = texts[textIndexRef.current % texts.length];
      current2.textContent = texts[(textIndexRef.current + 1) % texts.length];
    },
    [texts]
  );

  const doMorph = useCallback(() => {
    morphRef.current -= cooldownRef.current;
    cooldownRef.current = 0;

    let fraction = morphRef.current / morphTime;
    if (fraction > 1) {
      cooldownRef.current = cooldownTime;
      fraction = 1;
    }

    setStyles(fraction);

    if (fraction === 1) {
      textIndexRef.current++;
    }
  }, [setStyles]);

  const doCooldown = useCallback(() => {
    morphRef.current = 0;
    const [current1, current2] = [text1Ref.current, text2Ref.current];
    if (current1 && current2) {
      current2.style.filter = "none";
      current2.style.opacity = "100%";
      current1.style.filter = "none";
      current1.style.opacity = "0%";
    }
  }, []);

  useEffect(() => {
    let animationFrameId: number;
    const animate = () => {
      animationFrameId = requestAnimationFrame(animate);
      const newTime = new Date();
      const dt = (newTime.getTime() - timeRef.current.getTime()) / 1000;
      timeRef.current = newTime;

      cooldownRef.current -= dt;
      if (cooldownRef.current <= 0) doMorph();
      else doCooldown();
    };
    animate();
    return () => cancelAnimationFrame(animationFrameId);
  }, [doMorph, doCooldown]);

  return { text1Ref, text2Ref };
};

interface MorphingTextProps {
  className?: string;
  texts: string[];
}

export const MorphingText: React.FC<MorphingTextProps> = ({ texts, className }) => {
  const { text1Ref, text2Ref } = useMorphingText(texts);

  return (
    <div
      className={cn(
        "relative mx-auto flex h-10 w-full max-w-xl items-center justify-center text-center font-sans text-2xl font-semibold leading-none tracking-tight sm:text-3xl [filter:url(#litgraph-morph-threshold)_blur(0.45px)]",
        className
      )}
    >
      <span
        className="absolute inset-x-0 inline-block w-full select-none whitespace-nowrap"
        ref={text1Ref}
      />
      <span
        className="absolute inset-x-0 inline-block w-full select-none whitespace-nowrap"
        ref={text2Ref}
      />
      <svg className="fixed h-0 w-0" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <defs>
          <filter id="litgraph-morph-threshold">
            <feColorMatrix
              in="SourceGraphic"
              type="matrix"
              values="1 0 0 0 0
                      0 1 0 0 0
                      0 0 1 0 0
                      0 0 0 255 -140"
            />
          </filter>
        </defs>
      </svg>
    </div>
  );
};