import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-sans" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono" });

export const metadata: Metadata = {
  title: "LitGraph — Local Graph-RAG Research Workbench",
  description:
    "Offline visual PDF layout parsing, unified tri-index Graph-RAG, and exact sentence-level citation verification.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body
        className={`${inter.variable} ${mono.variable} h-screen w-screen overflow-hidden font-sans antialiased thermal-canvas selection:bg-orange-500/25 selection:text-amber-100`}
      >
        {children}
      </body>
    </html>
  );
}