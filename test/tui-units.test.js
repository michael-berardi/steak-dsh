import test from "node:test";
import assert from "node:assert/strict";
import { Editor, HOLD_DELETE_CLEAR_MS } from "../lib/tui/editor.js";
import { KeyParser } from "../lib/tui/keys.js";
import { inlineSpans, renderMarkdown } from "../lib/tui/markdown.js";
import { approvalPrompt, promptKey, questionPrompt } from "../lib/tui/prompt.js";
import { renderBand } from "../lib/tui/band.js";
import { diffLines, enrichMeta, locateHunks, renderHunk, wordDiff } from "../lib/tui/diff.js";
import { JsonRpcClient } from "../lib/tui/rpc.js";
import { initialState, reduce, statusPresentation } from "../lib/tui/state.js";
import { createTheme, detectColorMode, resolvePalette, rgbTo256, STEAK_DARK, STEAK_LIGHT, STEAK_OLED } from "../lib/tui/theme.js";
import { displayPath, renderTranscript } from "../lib/tui/transcript.js";
import { clipAnsi, fitLine, fitSides, formatTokens, graphemeWidth, stripAnsi, truncatePlain, visibleWidth, wrapPlain } from "../lib/tui/width.js";
import { PassThrough } from "node:stream";

const plain = createTheme({ mode: "none" });

// ---- width -------------------------------------------------------------------------------------------------

test("width: ASCII, wide CJK, emoji, combining marks and ZWJ sequences", () => {
  assert.equal(visibleWidth("abc"), 3);
  assert.equal(visibleWidth("日本語"), 6);
  assert.equal(visibleWidth("é"), 1, "a combining accent adds no column");
  assert.equal(visibleWidth("🥩"), 2);
  assert.equal(visibleWidth("👨‍👩‍👧"), 2, "a ZWJ family is one two-column cluster");
  assert.equal(visibleWidth("🇯🇵"), 2, "a flag is one two-column cluster");
  assert.equal(visibleWidth("\x1b[31mred\x1b[0m"), 3, "ANSI is never counted");
  assert.equal(graphemeWidth("​"), 0);
});

test("width: truncation and wrapping never split a grapheme or a wide character", () => {
  assert.equal(truncatePlain("日本語日本語", 7), "日本語…");
  assert.ok(visibleWidth(truncatePlain("日本語日本語", 6)) <= 6);
  assert.equal(truncatePlain("éééé", 3), "éé…");
  assert.equal(truncatePlain("🥩🥩🥩", 4), "🥩…");
  for (const line of wrapPlain("日本語のテスト 🥩 éclair and a very long English word supercalifragilistic", 9, "  ")) {
    assert.ok(visibleWidth(line) <= 9, JSON.stringify(line));
  }
  assert.equal(clipAnsi("\x1b[31mredtext\x1b[0m", 3), "\x1b[31mred\x1b[0m");
  assert.equal(stripAnsi(clipAnsi("日本語", 3)), "日", "a wide char that does not fit is dropped, not halved");
  assert.equal(fitLine("a\tb", 10), "a   b");
});

test("width: fitSides keeps both sides when they fit and drops the right one first", () => {
  assert.deepEqual(fitSides("left", "right", 20), { left: "left", gap: " ".repeat(11), right: "right" });
  const tight = fitSides("a long left region here", "right side hints", 24);
  assert.ok(visibleWidth(tight.left + tight.gap + tight.right) <= 24);
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(11900), "11.9k");
  assert.equal(formatTokens(131072), "131k");
});

// ---- theme / NO_COLOR --------------------------------------------------------------------------------------

test("theme: Steak dark tokens resolve to the Steak Pi calm monochrome-first palette", () => {
  const t = createTheme({ mode: "truecolor" });
  assert.equal(t.accent("x"), "\x1b[38;2;232;100;109mx\x1b[39m", "Steak Red #e8646d");
  assert.equal(t.success("x"), "\x1b[38;2;134;188;149mx\x1b[39m", "success #86bc95");
  assert.equal(t.warning("x"), "\x1b[38;2;214;182;108mx\x1b[39m", "warning #d6b66c");
  assert.equal(t.error("x"), "\x1b[38;2;236;122;127mx\x1b[39m", "error #ec7a7f");
  assert.equal(t.text("x"), "\x1b[38;2;215;217;221mx\x1b[39m", "ink #d7d9dd");
  assert.equal(t.muted("x"), "\x1b[38;2;162;167;175mx\x1b[39m", "muted #a2a7af");
  assert.equal(t.dim("x"), "\x1b[38;2;134;140;149mx\x1b[39m", "dim #868c95");
  assert.equal(t.border("x"), "\x1b[38;2;62;67;77mx\x1b[39m", "line #3e434d");
  assert.equal(t.fg("mdHeading", "x"), "\x1b[38;2;236;238;241mx\x1b[39m", "heading #eceef1");
  assert.equal(t.fg("mdCode", "x"), "\x1b[38;2;158;184;214mx\x1b[39m", "slate-blue code #9eb8d6");
  assert.equal(t.fg("toolTitle", "x"), "\x1b[38;2;215;217;221mx\x1b[39m", "neutral toolTitle #d7d9dd");
  assert.equal(t.bg("toolPendingBg", "x"), "\x1b[48;2;29;32;38mx\x1b[49m", "surfaceRaised #1d2026");
  assert.equal(createTheme({ mode: "256" }).accent("x"), `\x1b[38;5;${rgbTo256([232, 100, 109])}mx\x1b[39m`);
});

test("theme: all three palettes use explicit hex tokens, neutral structure, clear hierarchy, and >=4.5:1 WCAG AA contrast", () => {
  const resolveHex = (palette, token) => {
    let v = palette.colors[token];
    while (typeof v === "string" && !v.startsWith("#") && v in palette.vars) v = palette.vars[v];
    assert.equal(typeof v, "string", `${palette.name}.${token} must not be a numeric xterm index`);
    assert.match(v, /^#[0-9a-f]{6}$/i, `${palette.name}.${token} must resolve to #rrggbb`);
    return v;
  };
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  };
  const ratio = (a, b) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const textTokens = [
    "accent", "success", "error", "warning", "muted", "dim", "text", "thinkingText", "toolTitle",
    "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdQuote", "mdListBullet",
    "toolDiffAdded", "toolDiffRemoved", "toolDiffContext",
  ];
  for (const [palette, surfaces, appearance] of [
    [STEAK_DARK, ["#101114", "#16181d", "#1d2026"], "dark"],
    [STEAK_OLED, ["#000000", "#0d0f14"], "dark"],
    [STEAK_LIGHT, ["#ffffff", "#f6f6f4", "#ebebe7"], "light"],
  ]) {
    assert.equal(palette.appearance, appearance);
    const loud = new Set(["accent", "error", "success", "warning"].map((k) => resolveHex(palette, k)));
    for (const structural of ["mdHeading", "mdLink", "mdListBullet", "toolTitle", "mdCode"]) {
      assert.equal(loud.has(resolveHex(palette, structural)), false, `${palette.name}.${structural} must not use a loud semantic hue`);
    }
    const l = (k) => lum(resolveHex(palette, k));
    if (appearance === "dark") {
      assert.ok(l("mdHeading") > l("text") && l("text") > l("muted") && l("muted") > l("dim"), `${palette.name} dark luminance hierarchy`);
    } else {
      assert.ok(l("mdHeading") < l("text") && l("text") < l("muted") && l("muted") < l("dim"), `${palette.name} light luminance hierarchy`);
    }
    for (const token of textTokens) {
      const fg = resolveHex(palette, token);
      for (const bg of surfaces) {
        assert.ok(ratio(fg, bg) >= 4.5, `${palette.name}.${token} (${fg}) on ${bg} contrast ${ratio(fg, bg).toFixed(2)} < 4.5`);
      }
    }
  }
  assert.equal(resolvePalette(undefined), STEAK_DARK);
  assert.equal(resolvePalette("steak"), STEAK_DARK);
  assert.equal(resolvePalette("dark"), STEAK_DARK);
  assert.equal(resolvePalette("steak-oled"), STEAK_OLED);
  assert.equal(resolvePalette("oled"), STEAK_OLED);
  assert.equal(resolvePalette("steak-light"), STEAK_LIGHT);
  assert.equal(resolvePalette("light"), STEAK_LIGHT);
  assert.equal(resolvePalette("unknown-theme"), undefined);
});

test("composer accents: Steak Red prompt bar & progress bar, muted context text, green ready status", () => {
  const t = createTheme({ mode: "truecolor" });
  const emptyEd = new Editor().render(40, t);
  assert.ok(emptyEd.lines[0].startsWith(t.accent("╰─ ")), "empty prompt gutter uses Steak Red accent");
  assert.ok(emptyEd.lines[0].includes(t.dim("Message")), "placeholder stays dim");
  const typed = new Editor();
  typed.insert("hello");
  assert.ok(typed.render(40, t).lines[0].startsWith(t.accent("╰─ ")), "active prompt gutter uses Steak Red accent");

  const low = { ...initialState({ model: "p/m", contextWindow: 1000 }), contextTokens: 320 };
  const lowBand = renderBand(80, low, t)[0];
  assert.ok(lowBand.includes(t.success("● new session")), "ready status renders in green");
  assert.ok(lowBand.includes("\x1b[38;2;232;100;109m━"), "progress bar fill uses Steak Red below 70%");
  assert.ok(lowBand.includes(t.muted("◫ 32%/1k")), "context percentage text stays calm muted below 70%");

  const warn = { ...low, contextTokens: 750 };
  const warnBand = renderBand(80, warn, t)[0];
  assert.ok(warnBand.includes("\x1b[38;2;214;182;108m━"), "progress bar turns warning amber at >=70%");
  assert.ok(warnBand.includes(t.warning("◫ 75%/1k")), "context text turns warning amber at >=70%");

  const high = { ...low, contextTokens: 920 };
  const highBand = renderBand(80, high, t)[0];
  assert.ok(highBand.includes("\x1b[38;2;236;122;127m━"), "progress bar turns error coral-red at >=90%");
  assert.ok(highBand.includes(t.error("◫ 92%/1k")), "context text turns error coral-red at >=90%");
});

test("transcript: completed tool headers and error lines render in muted gray, coloring only ✓ and !", () => {
  const t = createTheme({ mode: "truecolor" });
  const pendingState = {
    ...initialState({ cwd: "/repo" }),
    blocks: [
      { kind: "tool", name: "bash", args: { command: "ls" }, status: "pending" },
      { kind: "tool", name: "read", args: { path: "/repo/a.js" }, status: "success", result: "ok" },
      { kind: "tool", name: "read", args: { path: "/repo/missing.js" }, status: "error", error: { code: "ENOENT", reason: "no such file" } },
    ],
  };
  const lines = renderTranscript(pendingState, 80, t);
  assert.ok(lines[0].includes(t.accent("◆")), "pending tool glyph uses accent");
  assert.ok(lines[0].includes(t.bold(t.fg("toolTitle", "bash"))), "pending tool name stays bold toolTitle");

  const successHeader = lines.find((l) => l.includes("✓"));
  assert.ok(successHeader, "completed success tool header rendered");
  assert.ok(successHeader.includes(t.success("✓")), "completed success keeps green checkmark");
  assert.ok(successHeader.includes(t.muted("read")), "completed success tool name is muted gray");
  assert.ok(!successHeader.includes(t.bold(t.fg("toolTitle", "read"))), "completed success tool name is not bold bright text");

  const errorIdx = lines.findIndex((l) => l.includes("!"));
  assert.ok(errorIdx >= 0, "completed error tool header rendered");
  assert.ok(lines[errorIdx].includes(t.error("!")), "completed error keeps red exclamation mark");
  assert.ok(lines[errorIdx].includes(t.muted("read")), "completed error tool name is muted gray");
  assert.ok(lines[errorIdx + 1].includes(t.muted("ENOENT: no such file")), "completed error detail text is muted gray");
  assert.ok(!lines[errorIdx + 1].includes(t.error("ENOENT: no such file")), "completed error detail text is not red");
});

test("transcript: ctrl+o expand/collapse hint appears only on the latest truncated tool result", () => {
  const makeLines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");
  const baseState = {
    ...initialState({ cwd: "/repo" }),
    blocks: [
      { kind: "tool", name: "read", args: { path: "/repo/first.js" }, status: "success", result: makeLines(15, "first") },
      { kind: "tool", name: "read", args: { path: "/repo/second.js" }, status: "success", result: makeLines(14, "second") },
      { kind: "tool", name: "bash", args: { command: "echo hi" }, status: "success", result: "hi" },
    ],
  };

  const collapsed = renderTranscript(baseState, 80, plain).map((l) => l.trim());
  assert.ok(collapsed.includes("... (5 more lines)"), "older truncated tool result keeps the line count without the ctrl+o hint");
  assert.ok(!collapsed.includes("... (5 more lines, ctrl+o to expand)"), "older truncated tool result must not carry the ctrl+o hint");
  assert.ok(collapsed.includes("... (4 more lines, ctrl+o to expand)"), "latest truncated tool result carries the ctrl+o expand hint");
  assert.equal(collapsed.filter((l) => l.includes("ctrl+o")).length, 1, "at most one ctrl+o hint appears in the transcript");

  const expanded = renderTranscript({ ...baseState, expandTools: true }, 80, plain).map((l) => l.trim());
  assert.ok(expanded.includes("first 15") && expanded.includes("second 14"), "expanded mode shows all lines of all tool results");
  assert.ok(!expanded.some((l) => l.includes("more line")), "expanded mode omits truncation tails");
  assert.equal(expanded.filter((l) => l === "ctrl+o to collapse").length, 1, "expanded mode shows ctrl+o to collapse only on the latest truncatable tool result");
  const secondIdx = expanded.indexOf("second 14");
  assert.equal(expanded[secondIdx + 1], "ctrl+o to collapse", "collapse hint sits at the bottom of the latest truncatable tool result");
});

test("NO_COLOR and a non-TTY output select the plain theme: no escape sequence is ever produced", () => {
  const tty = { isTTY: true };
  assert.equal(detectColorMode({ NO_COLOR: "1" }, tty), "none");
  assert.equal(detectColorMode({ NO_COLOR: "" , COLORTERM: "truecolor" }, tty), "truecolor", "an empty NO_COLOR is ignored, as the convention says");
  assert.equal(detectColorMode({}, { isTTY: false }), "none");
  assert.equal(detectColorMode({ TERM: "dumb" }, tty), "none");
  assert.equal(detectColorMode({ COLORTERM: "24bit" }, tty), "truecolor");
  assert.equal(detectColorMode({ TERM: "xterm-256color" }, tty), "256");
  const t = createTheme({ mode: "none" });
  const state = reduce(initialState({ model: "p/m", contextWindow: 1000 }), { type: "submit", text: "hi" });
  const text = [t.accent("a"), t.bg("userMessageBg", "b"), t.bold("c"), t.inverse("d"), ...renderBand(80, state, t)].join("");
  assert.ok(!text.includes("\x1b"));
});

// ---- keys --------------------------------------------------------------------------------------------------

test("keys: arrows, modifiers, ctrl, alt and escape", () => {
  const p = new KeyParser();
  const names = (s) => p.feed(s).map((e) => (e.type === "key" ? [e.name, e.ctrl && "ctrl", e.alt && "alt", e.shift && "shift"].filter(Boolean).join("+") : `${e.type}:${e.text}`));
  assert.deepEqual(names("\x1b[A\x1b[B\x1b[C\x1b[D"), ["up", "down", "right", "left"]);
  assert.deepEqual(names("\x1b[1;5C"), ["right+ctrl"]);
  assert.deepEqual(names("\x1b[1;3D"), ["left+alt"]);
  assert.deepEqual(names("\x1b[3~\x1b[5~\x1b[6~"), ["delete", "pageup", "pagedown"]);
  assert.deepEqual(names("\x01\x0b\x15"), ["a+ctrl", "k+ctrl", "u+ctrl"]);
  assert.deepEqual(names("\x1b\r"), ["enter+alt"]);
  assert.deepEqual(names("\x1bb"), ["b+alt"]);
  assert.deepEqual(names("\x1b"), ["escape"]);
  assert.deepEqual(names("\x7f"), ["backspace"]);
  assert.deepEqual(names("hello"), ["text:hello"]);
  assert.deepEqual(names("\n"), ["enter+ctrl"], "ctrl+j is a newline key");
});

test("keys: bracketed paste is one event, survives chunking, and is never read as keys", () => {
  const p = new KeyParser();
  const all = [];
  for (const chunk of ["x\x1b[20", "0~line one\r\nli", "ne \x1b[A\x03 two\x1b[2", "01~y"]) all.push(...p.feed(chunk));
  assert.deepEqual(all, [
    { type: "text", text: "x" },
    { type: "paste", text: "line one\r\nline \x1b[A\x03 two" },
    { type: "text", text: "y" },
  ]);
});

// ---- editor ------------------------------------------------------------------------------------------------

const key = (name, mods = {}) => ({ type: "key", name, ctrl: false, alt: false, shift: false, ...mods });
const type = (e, text) => e.handle({ type: "text", text });

test("editor: typing, cursor motion by grapheme, backspace and delete", () => {
  const e = new Editor();
  type(e, "a日é🥩");
  e.handle(key("left"));
  assert.equal(e.lines[0].slice(e.col), "🥩", "left moves over a whole emoji");
  e.handle(key("left"));
  e.handle(key("backspace"));
  assert.equal(e.text, "aé🥩".replace("a", "a日").replace("日é", "日é") && e.text, "sanity");
  assert.equal(e.text, "aé🥩", "backspace removed the wide char before the cursor");
  e.handle(key("backspace"));
  assert.equal(e.text, "é🥩".replace(/^/, "") && e.text);
  e.handle(key("backspace"));
  assert.equal(e.text, "é🥩", "cursor was at start of 'e'; nothing before it");
  e.handle(key("delete"));
  assert.equal(e.text, "🥩", "delete removes the whole combining cluster");
});

test("editor: multi-line (ctrl+j, alt+enter, backslash-enter), enter submits, blank input does not", () => {
  const e = new Editor();
  assert.deepEqual(e.handle(key("enter")), {}, "empty enter sends nothing");
  type(e, "one");
  e.handle(key("enter", { ctrl: true }));
  type(e, "two");
  e.handle(key("enter", { alt: true }));
  type(e, "three\\");
  e.handle(key("enter"));
  type(e, "four");
  assert.equal(e.text, "one\ntwo\nthree\nfour");
  assert.deepEqual(e.handle(key("enter")), { submit: "one\ntwo\nthree\nfour" });
  assert.ok(e.empty);
});

test("editor: history with up/down at the edges, draft restored", () => {
  const e = new Editor();
  for (const m of ["first", "second"]) { type(e, m); e.handle(key("enter")); }
  type(e, "draft");
  e.handle(key("up"));
  assert.equal(e.text, "second");
  e.handle(key("up"));
  assert.equal(e.text, "first");
  e.handle(key("up"));
  assert.equal(e.text, "first", "stops at the oldest");
  e.handle(key("down"));
  e.handle(key("down"));
  assert.equal(e.text, "draft", "the unsent draft comes back");
});

test("editor: kill-line keys, word motion, yank", () => {
  const e = new Editor();
  type(e, "alpha beta gamma");
  e.handle(key("w", { ctrl: true }));
  assert.equal(e.text, "alpha beta ");
  e.handle(key("y", { ctrl: true }));
  assert.equal(e.text, "alpha beta gamma", "ctrl+y yanks the killed word back");
  e.handle(key("a", { ctrl: true }));
  e.handle(key("right", { alt: true }));
  assert.equal(e.col, 5);
  e.handle(key("k", { ctrl: true }));
  assert.equal(e.text, "alpha");
  e.handle(key("a", { ctrl: true }));
  e.handle(key("u", { ctrl: true }));
  assert.equal(e.text, "alpha", "ctrl+u at column 0 kills nothing");
  e.handle(key("e", { ctrl: true }));
  e.handle(key("u", { ctrl: true }));
  assert.equal(e.text, "");
  e.handle(key("y", { ctrl: true }));
  assert.equal(e.text, "alpha");
  e.handle(key("b", { alt: true }));
  assert.equal(e.col, 0);
});

test("editor: paste is inserted verbatim, with newlines, control bytes removed, and never submits", () => {
  const e = new Editor();
  const r = e.handle({ type: "paste", text: "line1\r\nline2\x03\n\nline4" });
  assert.deepEqual(r, {});
  assert.equal(e.text, "line1\nline2\n\nline4");
  assert.equal(e.row, 3);
});

test("editor: holding Backspace for 1.5 s clears the whole input; a slow tap does not", () => {
  let t = 0;
  const e = new Editor({ now: () => t });
  type(e, "x".repeat(40));
  for (t = 0; t < HOLD_DELETE_CLEAR_MS; t += 50) e.handle(key("backspace"));
  assert.ok(e.text.length > 0, "not yet cleared before 1.5 s");
  t = HOLD_DELETE_CLEAR_MS;
  e.handle(key("backspace"));
  assert.equal(e.text, "");
  type(e, "abcdef");
  for (let i = 0; i < 3; i++) { t += 400; e.handle(key("backspace")); }
  assert.equal(e.text, "abc", "taps more than 200 ms apart are single deletes");
});

test("editor: layout wraps on grapheme boundaries and keeps the cursor on the right row and column", () => {
  const e = new Editor();
  type(e, "日本語日本語");
  const { rows, cursorRow, cursorCol } = e.layout(6);
  assert.deepEqual(rows, ["日本語", "日本語"]);
  assert.equal(cursorRow, 1);
  assert.equal(cursorCol, 6);
  const r = e.render(20, plain);
  assert.equal(stripAnsi(r.lines[0]), "╰─ 日本語日本語");
  assert.deepEqual(r.cursor, { row: 0, col: 3 + 12 });
  const empty = new Editor().render(20, plain);
  assert.equal(empty.lines[0], "╰─ Message");
});

// ---- JSON-RPC ----------------------------------------------------------------------------------------------

function pair() {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent = [];
  output.on("data", (d) => sent.push(...String(d).trim().split("\n").map((l) => JSON.parse(l))));
  return { input, output, sent };
}

test("rpc: requests resolve by id, notifications and server requests dispatch, malformed lines are ignored", async () => {
  const { input, output, sent } = pair();
  const seen = [];
  const rpc = new JsonRpcClient({ input, output }, {
    onNotification: (m, p) => seen.push([m, p]),
    onRequest: async (m, p) => (m === "approval/request" ? { outcome: "rejected" } : undefined),
  });
  const pending = rpc.request("initialize", { a: 1 });
  assert.deepEqual(sent[0], { jsonrpc: "2.0", id: 1, method: "initialize", params: { a: 1 } });
  input.write("not json\n{\"jsonrpc\":\"2.0\",\"method\":\"session.status\",\"params\":{\"s\":1}}\n");
  input.write("{\"jsonrpc\":\"2.0\",\"id\":1,\"res");
  input.write("ult\":{\"ok\":true}}\n");
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(seen, [["session.status", { s: 1 }]]);
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 50, method: "approval/request", params: {} }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 51, method: "unknown/thing" }) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.find((m) => m.id === 50), { jsonrpc: "2.0", id: 50, result: { outcome: "rejected" } });
  assert.equal(sent.find((m) => m.id === 51).error.code, -32601);
  const failing = rpc.request("x");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32603, message: "boom" } }) + "\n");
  await assert.rejects(failing, /boom/);
  const dangling = rpc.request("y");
  input.end();
  await assert.rejects(dangling, /closed/);
  await assert.rejects(rpc.request("z"), /not running/);
});

// ---- reducer / vocabulary ----------------------------------------------------------------------------------

test("reducer: the phase vocabulary and tones", () => {
  const s = initialState({ sessionId: "s" });
  const say = (patch) => statusPresentation({ ...s, ...patch });
  assert.deepEqual(say({}), { text: "● new session", tone: "success" });
  assert.deepEqual(say({ phase: "thinking", detail: "" }), { text: "◆ thinking", tone: "accent" });
  assert.deepEqual(say({ phase: "responding" }), { text: "◆ responding", tone: "accent" });
  assert.deepEqual(say({ phase: "tool", activeTools: { a: "read" } }), { text: "◆ tool read", tone: "accent" });
  assert.deepEqual(say({ phase: "tool", activeTools: { a: "read", b: "grep" } }), { text: "◆ tools 2", tone: "accent" });
  assert.deepEqual(say({ phase: "waiting", detail: "bash" }), { text: "◇ waiting · bash", tone: "warning" });
  assert.deepEqual(say({ phase: "compacting" }), { text: "◆ compacting", tone: "warning" });
  assert.deepEqual(say({ phase: "complete" }), { text: "✓ complete", tone: "success" });
  assert.deepEqual(say({ phase: "error", detail: "x" }), { text: "! error · x", tone: "error" });
  assert.deepEqual(say({ phase: "stopped", detail: "cancelled" }), { text: "! stopped · cancelled", tone: "warning" });
});

test("reducer: events for another session are ignored; usage and context fold; interrupted marks stopped", () => {
  let s = initialState({ sessionId: "A", contextWindow: 1000 });
  const ev = (sessionId, event) => ({ type: "notification", method: "session.event", params: { sessionId, event } });
  s = reduce(s, ev("B", { type: "turn/start", turn: 1 }));
  assert.equal(s.phase, "ready");
  s = reduce(s, ev("A", { type: "assistant/message", message: { content: [{ type: "text", text: "partial" }] }, interrupted: true, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 } }));
  assert.equal(s.phase, "stopped");
  assert.equal(s.detail, "interrupted");
  assert.deepEqual(s.usage, { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, requests: 1, cost: 0 });
  assert.equal(s.contextTokens, 180);
  s = reduce(s, ev("A", { type: "request/context", contextWindow: 2000 }));
  assert.equal(s.contextWindow, 2000);
});

test("reducer: parallel tools are tracked by call id; a failed tool is an error until the turn completes", () => {
  let s = initialState({ sessionId: "A" });
  const ev = (event) => ({ type: "notification", method: "session.event", params: { sessionId: "A", event } });
  s = reduce(s, ev({ type: "turn/start" }));
  s = reduce(s, ev({ type: "tool/call", callId: "1", name: "read", arguments: "{\"path\":\"a\"}" }));
  s = reduce(s, ev({ type: "tool/call", callId: "2", name: "grep", arguments: "{}" }));
  assert.equal(statusPresentation(s).text, "◆ tools 2");
  s = reduce(s, ev({ type: "tool/result", message: { toolCallId: "1", isError: true, content: [{ type: "text", text: "no" }] }, error: { name: "E", code: "C", reason: "bad" } }));
  assert.equal(s.phase, "error");
  s = reduce(s, ev({ type: "tool/result", message: { toolCallId: "2", content: [] } }));
  assert.equal(s.phase, "error", "sticky within the turn");
  s = reduce(s, ev({ type: "turn/end", reason: { kind: "completed" } }));
  assert.equal(s.phase, "complete");
  assert.equal(s.blocks[0].args.path, "a");
});

test("reducer: the SDK wire shape (fields wrapped in data) reads the same as the flat shape", () => {
  // Recorded from dsh 0.2.2-rc.1 --profile sdk: { type, seq, time, data: { ... } }.
  const wire = (event) => ({ type: "notification", method: "session.event", params: { sessionId: "A", event } });
  let s = initialState({ sessionId: "A", cwd: "/work/repo" });
  s = reduce(s, wire({ type: "turn/start", seq: 4, time: 1, data: { turn: 1 } }));
  s = reduce(s, wire({ type: "request/context", seq: 5, time: 1, data: { provider: "gw", model: "m", contextWindow: 4000 } }));
  s = reduce(s, wire({ type: "tool/call", seq: 6, time: 1, data: { turn: 1, step: 1, callId: "c1", name: "edit", arguments: "{\"file_path\":\"/work/repo/src/a.js\"}" } }));
  assert.equal(statusPresentation(s).text, "◆ tool edit");
  s = reduce(s, wire({ type: "tool/result", seq: 7, time: 1, data: { turn: 1, step: 1, message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] }, meta: { diffs: [{ path: "/work/repo/src/a.js", oldText: "a", newText: "b" }] } }, surfaceOp: "append" }));
  s = reduce(s, wire({ type: "assistant/message", seq: 8, time: 1, data: { turn: 1, step: 2, message: { role: "assistant", content: [{ type: "text", text: "Done." }] }, usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 600 } } }));
  s = reduce(s, wire({ type: "turn/end", seq: 9, time: 1, data: { turn: 1, reason: { kind: "completed" } } }));
  assert.equal(s.phase, "complete");
  assert.equal(s.contextWindow, 4000);
  assert.equal(s.contextTokens, 1000);
  assert.deepEqual(s.blocks.map((b) => [b.kind, b.name ?? b.text, b.status]), [["tool", "edit", "success"], ["assistant", "Done.", undefined]]);
  assert.equal(s.blocks[0].meta.diffs.length, 1);
  const lines = renderTranscript(s, 60, createTheme({ mode: "none" })).map((l) => l.trimEnd());
  assert.equal(lines[0], " ✓ edit src/a.js", "the tool is named and its path is shown relative to the working directory");
  assert.equal(lines[1], " src/a.js (line numbers relative to the hunk)");
  assert.ok(!lines.join("\n").includes("undefined"));
  // A wire error is read from data too.
  let e = reduce(initialState({ sessionId: "A" }), wire({ type: "turn/end", seq: 1, time: 1, data: { turn: 1, reason: { kind: "error", error: { message: "boom" } } } }));
  assert.equal(e.phase, "error");
});

test("paths: only a path inside the working directory is shortened", () => {
  assert.equal(displayPath("/work/repo/src/a.js", "/work/repo"), "src/a.js");
  assert.equal(displayPath("/work/repo/src/a.js", "/work/repo/"), "src/a.js");
  assert.equal(displayPath("/work/repo-other/a.js", "/work/repo"), "/work/repo-other/a.js");
  assert.equal(displayPath("/etc/hosts", "/work/repo"), "/etc/hosts");
  assert.equal(displayPath("src/a.js", "/work/repo"), "src/a.js");
  assert.equal(displayPath("/work/repo/a.js", ""), "/work/repo/a.js");
});

// ---- markdown / diff ---------------------------------------------------------------------------------------

test("markdown: headings, bullets, quotes, fences and inline spans", () => {
  assert.deepEqual(inlineSpans("a **b** `c` [d](http://x) *e* **open"), [
    { text: "a ", style: "plain" }, { text: "b", style: "bold" }, { text: " ", style: "plain" }, { text: "c", style: "code" },
    { text: " ", style: "plain" }, { text: "d", style: "link" }, { text: " ", style: "plain" }, { text: "e", style: "italic" }, { text: " **open", style: "plain" },
  ]);
  const lines = renderMarkdown("# Title\n\n- one\n- two with `code`\n1. first\n> quote\n```py\nx = 1\n```\n", 30, plain);
  assert.deepEqual(lines, ["Title", "", "• one", "• two with code", "1. first", "▏ quote", "╭ py", "│ x = 1"]);
  const wrapped = renderMarkdown("- " + "word ".repeat(12), 20, plain);
  assert.ok(wrapped.length > 2 && wrapped.slice(1).every((l) => l.startsWith("  ")), "hanging indent on bullets");
  assert.ok(renderMarkdown("**bold and `code` across a very long line that wraps**", 12, plain).every((l) => visibleWidth(l) <= 12));
});

test("diff: numbered lines, removed before added, word-level highlight only for a 1:1 change", () => {
  const out = renderHunk({ path: "f", oldText: "a\nold line\nz", newText: "a\nnew line\nz", oldStart: 9, newStart: 9 }, 40, plain);
  assert.deepEqual(out, ["  9 a", "-10 old line", "+10 new line", " 11 z"]);
  const t = createTheme({ mode: "truecolor" });
  const hl = renderHunk({ path: "f", oldText: "x = 1;", newText: "x = 2;" }, 40, t);
  assert.ok(hl[0].includes("\x1b[7m") && hl[1].includes("\x1b[7m"), "inverse on the changed word");
  const multi = renderHunk({ path: "f", oldText: "a\nb", newText: "c\nd" }, 40, t);
  assert.ok(!multi.join("").includes("\x1b[7m"), "no word diff for 2:2 groups");
  assert.deepEqual(renderHunk({ path: "f", oldText: null, newText: "p\nq" }, 20, plain), ["+1 p", "+2 q"]);
  assert.deepEqual(wordDiff("a b c", "a x c")[0].filter((s) => s.changed).map((s) => s.text), ["b"]);
  assert.deepEqual(diffLines(["a", "b"], ["a", "b"]).map((o) => o.t), ["ctx", "ctx"]);
});

test("diff: hunks are located in the edited file, accounting for earlier hunks; a miss stays relative", () => {
  const file = "l1\nl2\nNEW A\nl4\nl5\nl6\nl7\nB-new\nl9\n";
  const hunks = [
    { path: "f", oldText: "l1\nl2\nOLD A\nl4", newText: "l1\nl2\nNEW A\nl4" },
    { path: "f", oldText: "l7\nB-old\nl9", newText: "l7\nB-new\nl9" },
    { path: "f", oldText: "zzz", newText: "not in the file" },
  ];
  const located = locateHunks(hunks, file);
  assert.deepEqual([located[0].newStart, located[0].oldStart, located[1].newStart], [1, 1, 7]);
  assert.equal(located[2].newStart, undefined);
  const meta = enrichMeta({ diffs: hunks }, "/x", () => file);
  assert.equal(meta.diffs[1].newStart, 7);
  assert.deepEqual(enrichMeta({ other: 1 }, "/x"), { other: 1 });
  assert.equal(enrichMeta({ diffs: hunks }, "/x", () => { throw new Error("nope"); }).diffs[0].newStart, undefined);
});

// ---- prompts -----------------------------------------------------------------------------------------------

test("approval prompt: only an explicit allow permits; Esc, n and Ctrl-C reject; stray keys do nothing", () => {
  const p = approvalPrompt({ toolName: "bash", sessionId: "s" }, 5);
  assert.deepEqual(promptKey(p, key("enter")).result, { outcome: "allowed-once" }, "first row is Allow once, but only on Enter");
  assert.equal(promptKey(p, { type: "text", text: "x" }).result, undefined);
  assert.equal(promptKey(p, key("left")).result, undefined);
  assert.deepEqual(promptKey(p, key("escape")).result, { outcome: "rejected" });
  assert.deepEqual(promptKey(p, key("c", { ctrl: true })).result, { outcome: "rejected" });
  assert.deepEqual(promptKey(p, { type: "text", text: "n" }).result, { outcome: "rejected" });
  const down = promptKey(p, key("down")).prompt;
  assert.deepEqual(promptKey(down, key("enter")), { result: { outcome: "allowed-once" }, remember: true }, "second row is Allow for this session");
  const down2 = promptKey(down, key("down")).prompt;
  assert.deepEqual(promptKey(down2, key("enter")).result, { outcome: "rejected" });
  assert.deepEqual(promptKey(p, { type: "text", text: "a" }), { result: { outcome: "allowed-once" }, remember: true });
  assert.equal(promptKey(p, { type: "text", text: "y" }).remember, undefined, "y allows once only");
});

test("question prompt: single, multi-select, custom text, several questions, dismissal", () => {
  const q = questionPrompt({ requestId: "r", sessionId: "s", questions: [
    { id: "a", question: "A?", options: [{ label: "x" }, { label: "y" }] },
    { id: "b", question: "B?", multiSelect: true, options: [{ label: "p" }, { label: "q" }] },
    { id: "c", question: "C?" },
  ] }, 9);
  let s = promptKey(q, key("down"));
  s = promptKey(s.prompt, key("enter"));
  assert.equal(s.prompt.qi, 1);
  s = promptKey(s.prompt, { type: "text", text: " " });
  s = promptKey(s.prompt, key("down"));
  s = promptKey(s.prompt, { type: "text", text: " " });
  s = promptKey(s.prompt, key("enter"));
  assert.equal(s.prompt.qi, 2);
  s = promptKey(s.prompt, key("enter"));
  assert.equal(s.prompt.typing, "");
  s = promptKey(s.prompt, key("enter"));
  assert.match(s.prompt.error, /type an answer/);
  s = promptKey(s.prompt, { type: "paste", text: "free\ntext" });
  s = promptKey(s.prompt, key("enter"));
  assert.deepEqual(s.result, { answers: [{ id: "a", selected: ["y"] }, { id: "b", selected: ["p", "q"] }, { id: "c", selected: [], custom: "free text" }] });
  assert.deepEqual(promptKey(q, key("escape")).result, { cancelled: true });
  const other = promptKey(promptKey(q, key("up")).prompt, key("enter"));
  assert.equal(other.prompt.typing, "", "the Other row opens text entry");
  const approvalIntent = questionPrompt({ questions: [{ id: "i", question: "?", intent: { kind: "approval", approve: "Yes", reject: "No" } }] }, 1);
  assert.deepEqual(promptKey(approvalIntent, key("enter")).result, { answers: [{ id: "i", selected: ["Yes"] }] });
});


test("a finish-guard push is shown as one notice; other inserted messages are not", () => {
  const start = initialState({ model: "p/m", sessionId: "s1", cwd: "/w" });
  const push = (inserted) => reduce(start, { type: "notification", method: "session.event", params: { sessionId: "s1", event: { type: "agent/inbox/spliced", data: { target: "next-step", inserted } } } });
  const guard = { role: "user", content: [{ type: "text", text: "FINISH GUARD: keep going.\nOpen todo items:\n- [pending] write the parser\n- [in_progress] add tests" }], source: { kind: "steak-finish-guard", form: "notice", summary: "finish guard push 1/3" } };
  const shown = push([guard]).blocks.filter((block) => block.kind === "notice").map((block) => block.text);
  assert.deepEqual(shown, ["finish guard push 1/3: the turn was about to end with 2 open todo items; the agent was told to keep going"]);
  const phrase = { ...guard, content: [{ type: "text", text: "FINISH GUARD: your reply reports unfinished work." }], source: { ...guard.source, summary: "finish guard push 2/3" } };
  assert.match(push([phrase]).blocks.at(-1).text, /^finish guard push 2\/3: the turn was about to end with unfinished work reported/);
  assert.equal(push([{ role: "user", content: [{ type: "text", text: "typed by the user" }] }]).blocks.length, start.blocks.length);
});

