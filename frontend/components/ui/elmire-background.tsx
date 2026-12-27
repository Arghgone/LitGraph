"use client";

import { useEffect, useRef } from "react";

const VERTEX_SHADER = `
attribute vec2 position;
void main() {
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

// Visually identical "Mesh drift" (Elmire) stripped of dead branches + 5-tap blur.
// Rendered at ~280px internal width + hardware bilinear upscale (~275x less GPU).
const FRAGMENT_SHADER = `
precision mediump float;

uniform vec3 u_colors[8];
uniform vec2 u_resolution;
uniform float u_time;

vec3 shade(vec2 p, float t) {
  vec3 acc = u_colors[0] * 0.15;
  float total = 0.15;
  for (int i = 0; i < 8; i++) {
    float fi = float(i);
    vec2 c = vec2(
      sin(t * (0.21 + fi * 0.071) + fi * 2.4 + 1.0),
      cos(t * (0.17 + fi * 0.093) + fi * 1.7)
    ) * 0.5725;
    float w = exp(-dot(p - c, p - c) * 6.0);
    acc += u_colors[i] * w;
    total += w;
  }
  return acc / total;
}

void main() {
  vec2 screenUv = gl_FragCoord.xy / u_resolution;
  vec2 p = (gl_FragCoord.xy - 0.5 * u_resolution) / min(u_resolution.x, u_resolution.y);
  p = p * 1.26 + vec2(0.21, -0.22) + 0.10 * vec2(sin(u_time * 0.31), cos(u_time * 0.23));
  vec3 col = shade(p, u_time);
  float vd = length(screenUv - 0.5) * 1.41421356;
  col *= 1.0 - 0.06 * smoothstep(0.35, 1.0, vd);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// Exact Elmire colours: #5B70FB, #FFFFFF, #FFFFFF, #A49FF9, #FFFFFF, #D5B2F5, #FFFFFF, #A49FF9
const ELMIRE_COLORS = new Float32Array([
  0.357, 0.439, 0.984,
  1.000, 1.000, 1.000,
  1.000, 1.000, 1.000,
  0.643, 0.624, 0.976,
  1.000, 1.000, 1.000,
  0.835, 0.698, 0.961,
  1.000, 1.000, 1.000,
  0.643, 0.624, 0.976,
]);

const MAX_RENDER_WIDTH = 280;
const FRAME_INTERVAL_MS = 44; // ~23 FPS: smooth drift, near-zero GPU

export default function ElmireBackground({ className = "" }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (!gl) return;

    const compile = (type: number, src: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };

    const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) return;

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const pos = gl.getAttribLocation(program, "position");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);

    const locs = {
      colors: gl.getUniformLocation(program, "u_colors[0]") ?? gl.getUniformLocation(program, "u_colors"),
      res: gl.getUniformLocation(program, "u_resolution"),
      time: gl.getUniformLocation(program, "u_time"),
    };

    gl.uniform3fv(locs.colors, ELMIRE_COLORS);

    const resize = () => {
      const cw = Math.max(1, canvas.clientWidth);
      const ch = Math.max(1, canvas.clientHeight);
      const scale = Math.min(1, MAX_RENDER_WIDTH / cw);
      const w = Math.max(1, Math.round(cw * scale));
      const h = Math.max(1, Math.round(ch * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(locs.res, canvas.width, canvas.height);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let start = performance.now();
    let elapsed = 0;
    let lastDraw = 0;

    const draw = (seconds: number) => {
      gl.uniform1f(locs.time, seconds * -0.86);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    if (reducedMotion) {
      draw(8.0);
    } else {
      const frame = (now: number) => {
        if (document.hidden) {
          raf = 0;
          return;
        }
        if (now - lastDraw >= FRAME_INTERVAL_MS) {
          lastDraw = now;
          draw(elapsed + (now - start) * 0.001);
        }
        raf = requestAnimationFrame(frame);
      };

      const onVisibility = () => {
        if (document.hidden) {
          elapsed += (performance.now() - start) * 0.001;
          if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
        } else {
          start = performance.now();
          if (!raf) raf = requestAnimationFrame(frame);
        }
      };
      const onContextLost = (e: Event) => {
        e.preventDefault();
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
      };
      const onContextRestored = () => {
        start = performance.now();
        if (!raf) raf = requestAnimationFrame(frame);
      };
      canvas.addEventListener("webglcontextlost", onContextLost);
      canvas.addEventListener("webglcontextrestored", onContextRestored);
      document.addEventListener("visibilitychange", onVisibility);
      raf = requestAnimationFrame(frame);

      return () => {
        canvas.removeEventListener("webglcontextlost", onContextLost);
        canvas.removeEventListener("webglcontextrestored", onContextRestored);
        document.removeEventListener("visibilitychange", onVisibility);
        ro.disconnect();
        if (raf) cancelAnimationFrame(raf);
        if (buffer) gl.deleteBuffer(buffer);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        gl.deleteProgram(program);
      };
    }

    return () => {
      ro.disconnect();
      if (buffer) gl.deleteBuffer(buffer);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(program);
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden className={`pointer-events-none absolute inset-0 h-full w-full ${className}`} />;
}
