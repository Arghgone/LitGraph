import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LitGraph v4 — Spatial Offline GraphRAG Workspace",
  description:
    "Offline dark-glassmorphic PDF → GraphRAG workspace with optical provenance highlighting, multi-workspace isolation, and interactive cross-paper knowledge graph.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="optical-canvas antialiased overflow-hidden bg-[#050609] text-zinc-100 selection:bg-cyan-400/25 selection:text-cyan-50">
        {children}
      </body>
    </html>
  );
}
