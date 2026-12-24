"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

interface ThermalOrbProps {
  size?: number;
  active?: boolean;
  className?: string;
}

const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform float u_active;

vec3 thermalRamp(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.02, 0.02, 0.04);   // #05050a
  vec3 c1 = vec3(0.118, 0.106, 0.43); // #1e1b6e
  vec3 c2 = vec3(0.133, 0.827, 0.933);// #22d3ee
  vec3 c3 = vec3(0.859, 0.153, 0.467);// #db2777
  vec3 c4 = vec3(0.976, 0.451, 0.086);// #f97316
  vec3 c5 = vec3(0.996, 0.941, 0.541);// #fef08a
  vec3 c6 = vec3(1.0, 1.0, 1.0);      // #ffffff
  if (t < 0.18) return mix(c0, c1, t / 0.18);
  if (t < 0.38) return mix(c1, c2, (t - 0.18) / 0.20);
  if (t < 0.58) return mix(c2, c3, (t - 0.38) / 0.20);
  if (t < 0.76) return mix(c3, c4, (t - 0.58) / 0.18);
  if (t < 0.90) return mix(c4, c5, (t - 0.76) / 0.14);
  return mix(c5, c6, (t - 0.90) / 0.10);
}

void main() {
  vec2 p = (v_uv - 0.5) * 2.15;
  float r = length(p);
  float a = atan(p.y, p.x);

  // Smooth non-repeating organic morph: star (5) -> circle (0) -> clover (3)
  float m1 = 0.5 + 0.5 * sin(u_time * 0.65);
  float m2 = 0.5 + 0.5 * sin(u_time * 0.41 + 2.1);
  float starR = 0.72 + 0.16 * cos(5.0 * a + u_time * 0.45);
  float circleR = 0.76;
  float cloverR = 0.70 + 0.18 * cos(3.0 * a - u_time * 0.38);
  float targetR = mix(mix(starR, circleR, m1), cloverR, m2 * 0.7);

  float sdf = r - targetR;
  float mask = smoothstep(0.08, -0.08, sdf);
  float rim = exp(-abs(sdf) * 14.0);

  // Animated rolling heat wave across the orb interior
  float wave = 0.5 + 0.5 * sin(p.x * 3.1 - u_time * (1.2 + u_active * 1.8) + sin(p.y * 2.7 + u_time));
  float heat = clamp((1.0 - r / max(0.01, targetR)) * 0.75 + wave * 0.42 + rim * 0.32, 0.0, 1.0);
  vec3 col = thermalRamp(heat);

  float alpha = clamp(mask + rim * 0.45, 0.0, 1.0);
  gl_FragColor = vec4(col * alpha, alpha);
}`;

export function ThermalOrb({ size = 24, active = false, className }: ThermalOrbProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(size * dpr));
    canvas.height = Math.max(1, Math.round(size * dpr));

    const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true });
    let raf = 0;

    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, VERT);
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, FRAG);
      gl.compileShader(fs);
      const prog = gl.createProgram()!;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.useProgram(prog);

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, "a_pos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const uTime = gl.getUniformLocation(prog, "u_time");
      const uActive = gl.getUniformLocation(prog, "u_active");
      gl.viewport(0, 0, canvas.width, canvas.height);

      let t = 0;
      const draw = () => {
        t += activeRef.current ? 0.032 : 0.014;
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uTime, t);
        gl.uniform1f(uActive, activeRef.current ? 1.0 : 0.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        raf = window.requestAnimationFrame(draw);
      };
      raf = window.requestAnimationFrame(draw);

      return () => {
        window.cancelAnimationFrame(raf);
        gl.deleteProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (buf) gl.deleteBuffer(buf);
      };
    }

    // Clean Canvas2D thermal gradient fallback
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let t = 0;
    const drawFallback = () => {
      t += activeRef.current ? 0.05 : 0.02;
      const w = canvas.width;
      const h = canvas.height;
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.min(w, h) * (0.38 + Math.sin(t) * 0.05);
      ctx.clearRect(0, 0, w, h);
      const g = ctx.createRadialGradient(cx - r * 0.25, cy - r * 0.25, r * 0.1, cx, cy, r);
      g.addColorStop(0, "#fef08a");
      g.addColorStop(0.35, "#f97316");
      g.addColorStop(0.65, "#db2777");
      g.addColorStop(1, "#22d3ee");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      raf = window.requestAnimationFrame(drawFallback);
    };
    raf = window.requestAnimationFrame(drawFallback);
    return () => window.cancelAnimationFrame(raf);
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      className={cn("inline-block shrink-0", className)}
      aria-hidden="true"
    />
  );
}
