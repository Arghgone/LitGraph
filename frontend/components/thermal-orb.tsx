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
    float a = 0.52;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 4; i++) {
      v += a * noise(p);
      p = rot * p * 2.05;
      a *= 0.5;
    }
    return v;
  }

  // Measured thermal-camera color ramp:
  // void -> deep indigo -> cobalt -> cold cyan -> thermal magenta -> ember orange -> gold -> white-hot
  vec3 thermalRamp(float t) {
    t = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.020, 0.020, 0.045);
    vec3 c1 = vec3(0.095, 0.085, 0.380);
    vec3 c2 = vec3(0.115, 0.340, 0.860);
    vec3 c3 = vec3(0.130, 0.820, 0.935);
    vec3 c4 = vec3(0.885, 0.125, 0.460);
    vec3 c5 = vec3(0.975, 0.455, 0.090);
    vec3 c6 = vec3(0.992, 0.880, 0.285);
    vec3 c7 = vec3(1.000, 0.992, 0.955);

    if (t < 0.16) return mix(c0, c1, t / 0.16);
    if (t < 0.34) return mix(c1, c2, (t - 0.16) / 0.18);
    if (t < 0.50) return mix(c2, c3, (t - 0.34) / 0.16);
    if (t < 0.66) return mix(c3, c4, (t - 0.50) / 0.16);
    if (t < 0.80) return mix(c4, c5, (t - 0.66) / 0.14);
    if (t < 0.92) return mix(c5, c6, (t - 0.80) / 0.12);
    return mix(c6, c7, (t - 0.92) / 0.08);
  }

  void main() {
    vec2 p = (v_uv - 0.5) * 2.35;
    float r = length(p);
    float a = atan(p.y, p.x);

    // Organic non-repeating 3-shape morph cycle: star (4-point) -> circle -> clover (3-petal)
    float t = u_time;
    float cycle = mod(t * 0.42 + sin(t * 0.19) * 0.35, 3.0);
    float wStar = max(0.0, 1.0 - abs(cycle - 0.0)) + max(0.0, 1.0 - abs(cycle - 3.0));
    float wCircle = max(0.0, 1.0 - abs(cycle - 1.0));
    float wClover = max(0.0, 1.0 - abs(cycle - 2.0));
    float wSum = max(0.001, wStar + wCircle + wClover);
    wStar /= wSum;
    wCircle /= wSum;
    wClover /= wSum;

    float rotA = a + t * 0.48;
    float starR   = 0.64 + 0.17 * cos(4.0 * rotA) + 0.035 * cos(8.0 * rotA);
    float circleR = 0.72 + 0.02 * sin(2.0 * rotA + t * 1.1);
    float cloverR = 0.65 + 0.16 * cos(3.0 * (a - t * 0.36)) + 0.03 * cos(6.0 * (a - t * 0.36));

    float targetR = wStar * starR + wCircle * circleR + wClover * cloverR;
    float breathe = 1.0 + 0.035 * sin(t * 2.1) * (0.6 + 0.4 * u_active);
    float sdf = r - targetR * breathe;

    // Rolling thermal heat wave across the orb interior
    vec2 flowUv = p * 1.75 + vec2(cos(t * 0.55), sin(t * 0.43)) * 0.85;
    float n1 = fbm(flowUv + vec2(t * 0.28, -t * 0.22));
    float n2 = fbm(flowUv * 1.6 - vec2(t * 0.35, t * 0.18) + n1 * 0.65);

    float waveDir = dot(p, normalize(vec2(cos(t * 0.37), sin(t * 0.29))));
    float heatWave = 0.5 + 0.5 * sin(waveDir * 2.9 - t * (1.8 + 0.9 * u_active) + n1 * 2.4);

    float core = clamp(1.0 - smoothstep(-0.08, 0.78, r), 0.0, 1.0);
    float fresnel = smoothstep(0.32, 0.76, r / max(0.2, targetR));

    float temp = clamp(
      0.16
      + core * (0.44 + 0.14 * u_active)
      + heatWave * (0.34 + 0.10 * u_active)
      + (n2 - 0.42) * 0.36
      + fresnel * 0.14 * sin(a * 2.0 - t * 1.4),
      0.0,
      1.0
    );

    vec3 col = thermalRamp(temp);

    // Crisp specular glass rim & warm inner bloom
    float bodyMask = 1.0 - smoothstep(-0.055, 0.045, sdf);
    float haloMask = exp(-max(sdf, 0.0) * (5.2 - 1.1 * u_active)) * (0.42 + 0.18 * u_active);
    float rimGlow = exp(-abs(sdf) * 24.0) * (0.48 + 0.25 * u_active);

    vec3 rimTint = mix(vec3(0.20, 0.86, 0.98), vec3(1.0, 0.78, 0.42), heatWave);
    vec3 finalRgb = col * bodyMask + col * haloMask * 0.92 + rimTint * rimGlow * 0.65;
    float alpha = clamp(bodyMask + haloMask * 0.78 + rimGlow * 0.35, 0.0, 1.0);

    // Feather cleanly to 0 before canvas boundary so edges never clip
    float edgeFade = 1.0 - smoothstep(0.86, 1.12, r);
    gl_FragColor = vec4(finalRgb * edgeFade, alpha * edgeFade);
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
    const px = Math.max(24, Math.round(size * dpr));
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
          let simTime = 1.7;
          let smoothActive = activeRef.current ? 1 : 0;
          let last = performance.now();

          const render = (now: number) => {
            const dt = Math.min(0.05, (now - last) / 1000);
            last = now;
            const target = activeRef.current ? 1 : 0;
            smoothActive += (target - smoothActive) * Math.min(1, dt * 4.5);
            if (!reduced) {
              simTime += dt * (0.72 + smoothActive * 0.95);
            }
            gl.viewport(0, 0, px, px);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.uniform1f(uTime, simTime);
            gl.uniform1f(uActive, smoothActive);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            if (!reduced) {
              raf = requestAnimationFrame(render);
            }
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

    // Graceful Canvas2D thermal fallback
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    const draw2d = (now: number) => {
      const t = now * 0.001;
      ctx.clearRect(0, 0, px, px);
      const cx = px * 0.5;
      const cy = px * 0.5;
      const r = px * 0.42;
      const g = ctx.createRadialGradient(
        cx + Math.cos(t) * r * 0.22,
        cy + Math.sin(t * 0.8) * r * 0.22,
        r * 0.05,
        cx,
        cy,
        r
      );
      g.addColorStop(0, "#fffdf5");
      g.addColorStop(0.25, "#fde047");
      g.addColorStop(0.5, "#f97316");
      g.addColorStop(0.72, "#e11d74");
      g.addColorStop(0.88, "#22d3ee");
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