"use client";

import React, { useEffect, useRef } from "react";

export interface ThermalOrbProps {
  size?: number;
  active?: boolean;
  className?: string;
}

const VERT_SRC = `
  attribute vec2 a_pos;
  varying vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const FRAG_SRC = `
  precision highp float;
  varying vec2 v_uv;
  uniform float u_time;
  uniform float u_active;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 4; i++) {
      v += a * noise(p);
      p = rot * p * 2.02;
      a *= 0.5;
    }
    return v;
  }

  // Vivid luminous thermal-camera ramp (cobalt -> cyan -> magenta -> ember -> gold -> white-hot)
  vec3 thermalRamp(float t) {
    t = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.11, 0.14, 0.52);   // deep indigo-cobalt outer rim
    vec3 c1 = vec3(0.13, 0.45, 0.94);   // electric cobalt
    vec3 c2 = vec3(0.13, 0.84, 0.95);   // cold thermal cyan
    vec3 c3 = vec3(0.90, 0.14, 0.48);   // thermal magenta
    vec3 c4 = vec3(0.98, 0.46, 0.09);   // ember orange
    vec3 c5 = vec3(0.99, 0.88, 0.28);   // incandescent gold
    vec3 c6 = vec3(1.00, 0.99, 0.96);   // white-hot core

    if (t < 0.18) return mix(c0, c1, t / 0.18);
    if (t < 0.36) return mix(c1, c2, (t - 0.18) / 0.18);
    if (t < 0.54) return mix(c2, c3, (t - 0.36) / 0.18);
    if (t < 0.72) return mix(c3, c4, (t - 0.54) / 0.18);
    if (t < 0.88) return mix(c4, c5, (t - 0.72) / 0.16);
    return mix(c5, c6, (t - 0.88) / 0.12);
  }

  void main() {
    // Generous margin around (0,0) so bloom never clips square canvas edges
    vec2 p = (v_uv - 0.5) * 2.85;
    float r = length(p);
    float a = atan(p.y, p.x);
    float t = u_time;

    // Strictly centered 4-fold symmetric morph cycle: 4-pt star -> circle -> 4-lobe clover
    float phase = mod(t * 0.42, 3.0);
    float s0 = smoothstep(0.0, 1.0, phase);
    float s1 = smoothstep(1.0, 2.0, phase);
    float s2 = smoothstep(2.0, 3.0, phase);

    float wStar   = (1.0 - s0) + s2;
    float wCircle = s0 * (1.0 - s1);
    float wClover = s1 * (1.0 - s2);

    float aSpin = a + t * 0.42;
    float starR   = 0.70 + 0.17 * cos(4.0 * aSpin) + 0.03 * cos(8.0 * aSpin);
    float circleR = 0.78;
    float cloverR = 0.73 + 0.12 * cos(4.0 * (a - t * 0.32) + 0.78539) - 0.04 * cos(8.0 * (a - t * 0.32));

    float targetR = wStar * starR + wCircle * circleR + wClover * cloverR;
    float breathe = 1.0 + 0.03 * sin(t * 2.4) * (0.65 + 0.35 * u_active);
    float sdf = r - targetR * breathe;

    // Centered radial thermal pulse + subtle organic plasma turbulence (never dims one side black)
    float normR = clamp(r / max(0.25, targetR), 0.0, 1.5);
    float core = pow(clamp(1.0 - normR * 0.92, 0.0, 1.0), 1.15);

    vec2 nUv = p * 1.85;
    float n1 = fbm(nUv + vec2(cos(t * 0.45), sin(t * 0.38)) * 0.85);
    float n2 = fbm(nUv * 1.55 - vec2(sin(t * 0.52), cos(t * 0.41)) * 0.65 + n1 * 0.45);

    // Symmetrical outward-rolling thermal ring wave
    float ringWave = 0.5 + 0.5 * sin(normR * 6.2 - t * (2.5 + 1.2 * u_active) + n1 * 1.8);
    float temp = clamp(
      0.16
      + core * (0.64 + 0.10 * u_active)
      + ringWave * 0.22
      + (n2 - 0.45) * 0.18,
      0.08,
      1.0
    );

    vec3 col = thermalRamp(temp);

    // Smooth body + centered chromatic outer aura
    float body = 1.0 - smoothstep(-0.08, 0.07, sdf);
    float halo = exp(-max(sdf, 0.0) * (3.9 - 0.7 * u_active)) * (0.48 + 0.18 * u_active);
    float rim  = exp(-abs(sdf) * 18.0) * 0.36;

    vec3 rimCol = mix(vec3(0.18, 0.85, 0.98), vec3(0.99, 0.55, 0.16), ringWave);
    vec3 rgb = col * body + col * halo * 0.85 + rimCol * rim;
    float alpha = clamp(body + halo * 0.82 + rim * 0.3, 0.0, 1.0);

    float edgeFade = 1.0 - smoothstep(1.08, 1.40, r);
    gl_FragColor = vec4(rgb * edgeFade, alpha * edgeFade);
  }
`;

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

export function ThermalOrb({ size = 28, active = false, className = "" }: ThermalOrbProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.max(32, Math.round(size * dpr));
    canvas.width = px;
    canvas.height = px;

    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const gl = canvas.getContext("webgl", {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: "high-performance",
    });

    if (gl) {
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      const prog = gl.createProgram();
      if (vs && fs && prog) {
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          gl.useProgram(prog);
          const buf = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
            gl.STATIC_DRAW
          );
          const loc = gl.getAttribLocation(prog, "a_pos");
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

          const uTime = gl.getUniformLocation(prog, "u_time");
          const uActive = gl.getUniformLocation(prog, "u_active");

          let raf = 0;
          let simTime = 0.6;
          let smoothActive = activeRef.current ? 1 : 0;
          let last = performance.now();

          const render = (now: number) => {
            const dt = Math.min(0.05, (now - last) / 1000);
            last = now;
            const target = activeRef.current ? 1 : 0;
            smoothActive += (target - smoothActive) * Math.min(1, dt * 4.5);
            if (!reduced) {
              simTime += dt * (0.78 + smoothActive * 0.95);
            }
            gl.viewport(0, 0, px, px);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.uniform1f(uTime, simTime);
            gl.uniform1f(uActive, smoothActive);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            if (!reduced) raf = requestAnimationFrame(render);
          };

          raf = requestAnimationFrame(render);
          return () => {
            cancelAnimationFrame(raf);
            gl.deleteBuffer(buf);
            gl.deleteProgram(prog);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
          };
        }
      }
    }

    // Centered Canvas2D fallback
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    const draw2d = (now: number) => {
      const t = now * 0.001;
      ctx.clearRect(0, 0, px, px);
      const cx = px * 0.5;
      const cy = px * 0.5;
      const r = px * (0.4 + Math.sin(t * 2.2) * 0.03);
      const g = ctx.createRadialGradient(cx, cy, r * 0.04, cx, cy, r);
      g.addColorStop(0, "#fffef5");
      g.addColorStop(0.24, "#fde047");
      g.addColorStop(0.48, "#f97316");
      g.addColorStop(0.68, "#e11d74");
      g.addColorStop(0.86, "#22d3ee");
      g.addColorStop(1, "rgba(5,5,8,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      if (!reduced) raf = requestAnimationFrame(draw2d);
    };
    raf = requestAnimationFrame(draw2d);
    return () => cancelAnimationFrame(raf);
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      style={{ width: size, height: size }}
      className={`pointer-events-none block shrink-0 select-none ${className}`}
      aria-hidden="true"
    />
  );
}

export default ThermalOrb;