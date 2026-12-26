import type { Metadata } from "next";
import { JetBrains_Mono } from "next/font/google";
import "./fonts-local.css";
import "./globals.css";

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains",
});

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
    <html
      lang="en"
      className={`dark ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body className="h-screen w-screen overflow-hidden font-sans antialiased thermal-canvas selection:bg-orange-500/25 selection:text-amber-100">
        {children}
      </body>
    </html>
  );
}