import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LitGraph v3.0 — Offline GraphRAG Research Workspace",
  description: "Offline visual PDF → GraphRAG workspace with PDF.js bounding-box provenance and interactive cross-paper knowledge graph.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased overflow-hidden bg-[#090b10] text-zinc-100 selection:bg-indigo-500/35 selection:text-white">
        {children}
      </body>
    </html>
  );
}
