import type { Metadata } from "next";
import { JetBrains_Mono, Lora, Manrope } from "next/font/google";
import "./globals.css";

const manrope = Manrope({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-sans",
});
const lora = Lora({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  style: ["normal", "italic"],
  variable: "--font-serif",
});
const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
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
      className={`dark ${manrope.variable} ${lora.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body className="h-screen w-screen overflow-hidden font-sans antialiased thermal-canvas selection:bg-orange-500/25 selection:text-amber-100">
        {children}
      </body>
    </html>
  );
}