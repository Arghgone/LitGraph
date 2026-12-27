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
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem("theme");var d=t==="light"?false:t==="dark"?true:window.matchMedia("(prefers-color-scheme: dark)").matches;var r=document.documentElement;if(d){r.classList.add("dark");r.classList.remove("light");}else{r.classList.remove("dark");r.classList.add("light");}}catch(e){}})();`,
          }}
        />
      </head>
      <body className="h-screen w-screen overflow-hidden font-sans antialiased thermal-canvas selection:bg-orange-500/25 selection:text-amber-100">
        {children}
      </body>
    </html>
  );
}