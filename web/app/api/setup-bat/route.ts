import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const host = req.headers.get("host") || "getlitgraph.vercel.app";
  const proto = req.headers.get("x-forwarded-proto") || (host.includes("localhost") ? "http" : "https");
  const rawProfile = (req.nextUrl.searchParams.get("profile") || "auto").toLowerCase();
  const profile = ["auto", "gpu", "cpu"].includes(rawProfile) ? rawProfile : "auto";
  const scriptUrl = `${proto}://${host}/install.ps1`;

  const bat = [
    "@echo off",
    "setlocal",
    "title LitGraph Offline 1-Click Installer",
    "echo.",
    `echo [LitGraph] Bootstrapping offline installation (Profile: ${profile.toUpperCase()})...`,
    "echo.",
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:LITGRAPH_PROFILE='${profile}'; irm '${scriptUrl}' | iex"`,
    "echo.",
    "pause",
    "endlocal",
    "",
  ].join("\r\n");

  return new NextResponse(bat, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="LitGraph-Setup-${profile}.bat"`,
      "Cache-Control": "no-store",
    },
  });
}
