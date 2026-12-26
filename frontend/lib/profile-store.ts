export interface UserProfile {
  displayName: string;
}

const PROFILE_KEY = "litgraph_profile_v1";

export function loadUserProfile(): UserProfile {
  if (typeof window === "undefined") return { displayName: "" };
  try {
    const raw = window.localStorage.getItem(PROFILE_KEY);
    if (!raw) return { displayName: "" };
    const parsed = JSON.parse(raw);
    return {
      displayName: typeof parsed?.displayName === "string" ? parsed.displayName.trim() : "",
    };
  } catch {
    return { displayName: "" };
  }
}

export function saveUserProfile(profile: UserProfile): UserProfile {
  const clean: UserProfile = { displayName: profile.displayName.trim() };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PROFILE_KEY, JSON.stringify(clean));
    } catch {
      /* ignore storage errors */
    }
  }
  return clean;
}

export function buildDynamicGreeting(
  displayName: string,
  paperCount: number,
  now: Date = new Date()
): { headline: string; subline: string } {
  const name = displayName.trim();
  const suffix = name ? `, ${name}` : "";
  const month = now.getMonth(); // 0-indexed
  const date = now.getDate();
  const day = now.getDay(); // 0 = Sun, 6 = Sat
  const hour = now.getHours();

  let headline: string;
  if (month === 0 && date <= 3) {
    headline = `Happy New Year${suffix}`;
  } else if (month === 11 && date >= 24) {
    headline = `Year-end wrap-up${suffix}`;
  } else if (hour >= 5 && hour < 8) {
    headline = `Early morning${suffix}`;
  } else if (hour >= 8 && hour < 12) {
    headline = `Good morning${suffix}`;
  } else if (hour >= 12 && hour < 17) {
    headline = `Good afternoon${suffix}`;
  } else if (hour >= 17 && hour < 21) {
    headline = `Good evening${suffix}`;
  } else {
    headline = name ? `Late-night research, ${name}` : "Late-night research";
  }

  let dayNote = "";
  if (month === 0 && date <= 3) {
    dayNote = "Fresh start for your research notes.";
  } else if (month === 11 && date >= 24) {
    dayNote = "Quiet stretch to tie loose threads together.";
  } else if (day === 1) {
    dayNote = "Fresh week, clean slate.";
  } else if (day === 5) {
    dayNote = "Friday wrap-up — synthesize what matters.";
  } else if (day === 0 || day === 6) {
    dayNote = "Weekend deep focus.";
  }

  const corpusNote =
    paperCount === 0
      ? "Drop PDFs anywhere or use + in the composer to begin."
      : `${paperCount} paper${paperCount === 1 ? "" : "s"} indexed locally · exact page-level verification`;

  return {
    headline,
    subline: dayNote && paperCount > 0 ? `${dayNote} ${corpusNote}` : dayNote || corpusNote,
  };
}
