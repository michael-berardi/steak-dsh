/**
 * Theme: Steak Pi's calm monochrome-first tokens (dark, OLED, light) with sparing semantic hues and a signature
 * Steak Red composer accent. Every token is explicit hex (no xterm-256 indices). Colour is truecolor, 256-colour
 * or none. NO_COLOR and a non-TTY output mean none: every painter returns its text unchanged, so a captured frame
 * is plain text.
 */

const SHARED_COLORS = {
  accent: "accent",
  border: "line",
  borderAccent: "accent",
  borderMuted: "lineSoft",
  success: "success",
  error: "error",
  warning: "warning",
  muted: "muted",
  dim: "dim",
  text: "ink",
  thinkingText: "dim",
  selectedBg: "surfaceRaised",
  userMessageBg: "surfaceRaised",
  toolPendingBg: "surfaceRaised",
  toolSuccessBg: "surface",
  toolErrorBg: "surface",
  toolTitle: "ink",
  toolDiffAdded: "success",
  toolDiffRemoved: "error",
  toolDiffContext: "dim",
  mdHeading: "heading",
  mdLink: "ink",
  mdLinkUrl: "dim",
  mdCode: "code",
  mdCodeBlockBorder: "line",
  mdQuote: "muted",
  mdQuoteBorder: "line",
  mdHr: "line",
  mdListBullet: "dim",
};

export const STEAK_DARK = {
  name: "steak",
  appearance: "dark",
  vars: {
    heading: "#eceef1",
    ink: "#d7d9dd",
    muted: "#a2a7af",
    dim: "#868c95",
    code: "#9eb8d6",
    string: "#a3c9ab",
    number: "#d6b98c",
    accent: "#e8646d",
    error: "#ec7a7f",
    success: "#86bc95",
    warning: "#d6b66c",
    line: "#3e434d",
    lineSoft: "#2c3038",
    surface: "#16181d",
    surfaceRaised: "#1d2026",
  },
  colors: SHARED_COLORS,
};

export const STEAK_OLED = {
  name: "steak-oled",
  appearance: "dark",
  vars: {
    heading: "#f2f3f5",
    ink: "#e2e4e8",
    muted: "#a8adb5",
    dim: "#8a9099",
    code: "#a8c2e0",
    string: "#a9d2b2",
    number: "#dfc195",
    accent: "#ea5e68",
    error: "#f58287",
    success: "#8fc79e",
    warning: "#dfc07a",
    line: "#343842",
    lineSoft: "#23262d",
    surface: "#000000",
    surfaceRaised: "#0d0f14",
  },
  colors: SHARED_COLORS,
};

export const STEAK_LIGHT = {
  name: "steak-light",
  appearance: "light",
  vars: {
    heading: "#141414",
    ink: "#262626",
    muted: "#525252",
    dim: "#636363",
    code: "#325275",
    string: "#2e6a43",
    number: "#7a5310",
    accent: "#b82e35",
    error: "#a32229",
    success: "#235f37",
    warning: "#764f00",
    line: "#c8c8c2",
    lineSoft: "#deded8",
    surface: "#f6f6f4",
    surfaceRaised: "#ebebe7",
  },
  colors: SHARED_COLORS,
};

export const THEME_ENV = "STEAK_DSH_THEME";
export const THEME_NAMES = ["steak", "steak-oled", "steak-light"];
export const PALETTES = {
  steak: STEAK_DARK,
  dark: STEAK_DARK,
  "steak-oled": STEAK_OLED,
  oled: STEAK_OLED,
  "steak-light": STEAK_LIGHT,
  light: STEAK_LIGHT,
};

/** Resolve a theme name (or undefined/empty for default dark). Returns undefined on unknown names. */
export function resolvePalette(name) {
  if (name === undefined || name === null) return STEAK_DARK;
  const key = String(name).trim().toLowerCase();
  if (key === "") return STEAK_DARK;
  return PALETTES[key];
}

function resolve(token, theme) {
  let value = theme.colors[token];
  while (typeof value === "string" && !value.startsWith("#") && value in theme.vars) value = theme.vars[value];
  return value;
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Nearest xterm-256 index for an RGB triple (colour cube or grey ramp). */
export function rgbTo256([r, g, b]) {
  const level = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
  const cube = [r, g, b].map(level);
  const cubeIndex = 16 + 36 * cube[0] + 6 * cube[1] + cube[2];
  const cubeRgb = cube.map((l) => (l === 0 ? 0 : 55 + 40 * l));
  const grey = Math.round(((r + g + b) / 3 - 8) / 10);
  const greyIndex = 232 + Math.max(0, Math.min(23, grey));
  const greyLevel = 8 + 10 * Math.max(0, Math.min(23, grey));
  const dist = (a) => (r - a[0]) ** 2 + (g - a[1]) ** 2 + (b - a[2]) ** 2;
  return dist([greyLevel, greyLevel, greyLevel]) < dist(cubeRgb) ? greyIndex : cubeIndex;
}

/** The colour mode for an output stream and environment: "truecolor" | "256" | "none". */
export function detectColorMode(env = process.env, stream = process.stdout) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
  if (!stream?.isTTY) return "none";
  if (env.TERM === "dumb") return "none";
  if (/truecolor|24bit/i.test(env.COLORTERM ?? "")) return "truecolor";
  return "256";
}

/** Build a theme: `fg(token, text)`, `bg(token, text)`, `bold`, `inverse`, `strike`, `underline` and helpers. */
export function createTheme({ mode = "none", palette = STEAK_DARK } = {}) {
  const color = mode !== "none";
  const sgr = (open, close) => (text) => (color && text !== "" ? `\x1b[${open}m${text}\x1b[${close}m` : text);
  const code = (token, layer) => {
    const value = resolve(token, palette);
    if (value === undefined) return undefined;
    if (typeof value === "number") return `${layer ? 48 : 38};5;${value}`;
    if (mode === "truecolor") return `${layer ? 48 : 38};2;${hexToRgb(value).join(";")}`;
    return `${layer ? 48 : 38};5;${rgbTo256(hexToRgb(value))}`;
  };
  const fg = (token, text) => {
    const open = color ? code(token, 0) : undefined;
    return open && text !== "" ? `\x1b[${open}m${text}\x1b[39m` : text;
  };
  const bg = (token, text) => {
    const open = color ? code(token, 1) : undefined;
    return open && text !== "" ? `\x1b[${open}m${text}\x1b[49m` : text;
  };
  const theme = {
    name: palette.name ?? "steak",
    appearance: palette.appearance ?? "dark",
    mode, color, fg, bg,
    bold: sgr("1", "22"), inverse: sgr("7", "27"), strike: sgr("9", "29"), underline: sgr("4", "24"), italic: sgr("3", "23"),
    // Semantic painters, the same set the Steak Pi band asks its theme for.
    accent: (t) => fg("accent", t), border: (t) => fg("border", t), text: (t) => fg("text", t), muted: (t) => fg("muted", t), dim: (t) => fg("dim", t),
    success: (t) => fg("success", t), warning: (t) => fg("warning", t), error: (t) => fg("error", t),
  };
  return theme;
}

/** Paint the tone names the status vocabulary uses. */
export function toneFor(theme, tone) {
  return { dim: theme.dim, accent: theme.accent, success: theme.success, warning: theme.warning, error: theme.error }[tone] ?? theme.text;
}
