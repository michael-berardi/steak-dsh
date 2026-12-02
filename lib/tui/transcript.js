/**
 * Transcript rendering: state.blocks -> painted lines, each at most `width` columns.
 * User messages and tool cards sit on raised background slabs; thinking renders dim; assistant text goes through
 * the minimal Markdown pass; tool results preview 10 lines with a "... (N more lines)" tail
 * (and the ctrl+o hint on the latest truncatable tool result only).
 */
import { shortArgs } from "../render.js";
import { renderHunk } from "./diff.js";
import { renderMarkdown } from "./markdown.js";
import { TOOL_PREVIEW_LINES } from "./state.js";
import { fitLine, padAnsi, visibleWidth, wrapPlain } from "./width.js";

/** A background slab: every line padded to `width`, one column of padding each side. */
function slab(lines, width, token, theme) {
  const inner = width - 2;
  return lines.map((line) => theme.bg(token, " " + padAnsi(line, inner) + " "));
}

function userLines(block, width, theme) {
  const body = wrapPlain(block.text, width - 2).map((l) => l.trimEnd());
  return slab(body.length ? body : [""], width, "userMessageBg", theme);
}

function thinkingLines(block, width, state, theme) {
  const lines = block.text.trim().split("\n");
  if (!state.showThinking) return [theme.dim(fitLine(` ⋯ thinking (${lines.length} line${lines.length === 1 ? "" : "s"}) · ctrl+t to show`, width))];
  const painted = wrapPlain(block.text.trim(), width - 2).map((l) => " " + theme.italic(theme.fg("thinkingText", l.trimEnd())));
  return painted;
}

/** A path inside the session's working directory, shown relative to it; any other value is returned unchanged. */
export function displayPath(path, cwd) {
  if (typeof path !== "string" || !cwd) return path;
  const root = cwd.replace(/\/+$/, "");
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** Tool arguments for the header line: file paths under the working directory are shortened. */
function displayArgs(args, cwd) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...args };
  for (const key of ["file_path", "path"]) if (typeof out[key] === "string") out[key] = displayPath(out[key], cwd);
  return out;
}

function toolHeader(block, width, theme, cwd) {
  const pending = block.status === "pending";
  const glyph = pending ? theme.accent("◆") : block.status === "success" ? theme.success("✓") : theme.error("!");
  const name = pending ? theme.bold(theme.fg("toolTitle", block.name)) : theme.muted(block.name);
  const args = shortArgs(displayArgs(block.args, cwd));
  const used = 2 + visibleWidth(block.name) + 1;
  return `${glyph} ${name}${args ? " " + theme.muted(fitLine(args, Math.max(1, width - 2 - used))) : ""}`;
}

function isTruncatableTool(block) {
  if (block.kind !== "tool" || block.status === "pending" || block.status === "error") return false;
  if (Array.isArray(block.meta?.diffs) && block.meta.diffs.length > 0) return false;
  const text = (block.result ?? "").replace(/\s+$/, "");
  return Boolean(text) && text.split("\n").length > TOOL_PREVIEW_LINES;
}

function resultLines(block, inner, state, theme, { showExpandHint = false } = {}) {
  const out = [];
  const hunks = block.meta?.diffs;
  if (block.status !== "error" && Array.isArray(hunks) && hunks.length > 0) {
    hunks.forEach((hunk, index) => {
      const where = hunk.newStart === undefined ? " (line numbers relative to the hunk)" : "";
      out.push(theme.muted(fitLine(`${displayPath(hunk.path, state.cwd)}${hunks.length > 1 ? ` · hunk ${index + 1}/${hunks.length}` : ""}${where}`, inner)));
      out.push(...renderHunk(hunk, inner, theme));
    });
    return out;
  }
  const text = (block.result ?? "").replace(/\s+$/, "");
  if (block.status === "error") {
    const reason = block.error?.reason ?? text;
    const code = block.error?.code;
    const message = code && reason && code.toLowerCase() !== String(reason).toLowerCase() ? `${code}: ${reason}` : reason || code || "";
    wrapPlain(message.trim(), inner).forEach((l) => out.push(theme.muted(l.trimEnd())));
    return out.slice(0, state.expandTools ? Infinity : TOOL_PREVIEW_LINES);
  }
  if (!text) return out;
  const all = text.split("\n");
  const shown = state.expandTools ? all : all.slice(0, TOOL_PREVIEW_LINES);
  for (const l of shown) out.push(theme.muted(fitLine(l, inner)));
  if (all.length > shown.length) {
    const more = all.length - shown.length;
    const tail = `... (${more} more line${more === 1 ? "" : "s"}${showExpandHint ? ", ctrl+o to expand" : ""})`;
    out.push(theme.muted(fitLine(tail, inner)));
  } else if (state.expandTools && showExpandHint && all.length > TOOL_PREVIEW_LINES) {
    out.push(theme.dim(fitLine("ctrl+o to collapse", inner)));
  }
  return out;
}

function toolLines(block, width, state, theme, options) {
  const inner = width - 2;
  const body = [toolHeader(block, width, theme, state.cwd), ...(block.status === "pending" ? [] : resultLines(block, inner, state, theme, options))];
  const token = block.status === "pending" ? "toolPendingBg" : block.status === "success" ? "toolSuccessBg" : "toolErrorBg";
  return slab(body, width, token, theme);
}

export function blockLines(block, width, state, theme, options = {}) {
  switch (block.kind) {
    case "user": return userLines(block, width, theme);
    case "assistant": return renderMarkdown(block.text, width - 2, theme).map((l) => (l === "" ? "" : " " + l));
    case "thinking": return thinkingLines(block, width, state, theme);
    case "tool": return toolLines(block, width, state, theme, options);
    case "error": return wrapPlain(block.text, width - 4).map((l, i) => (i === 0 ? theme.error(" ! ") + theme.error(l.trimEnd()) : "   " + theme.muted(l.trimEnd())));
    case "notice": return wrapPlain(block.text, width - 4).map((l, i) => theme.dim((i === 0 ? " · " : "   ") + l.trimEnd()));
    default: return [];
  }
}

/** All transcript lines, with one blank line between blocks. */
export function renderTranscript(state, width, theme) {
  let latestTruncatableIndex = -1;
  for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
    if (isTruncatableTool(state.blocks[i])) {
      latestTruncatableIndex = i;
      break;
    }
  }
  const lines = [];
  state.blocks.forEach((block, index) => {
    const previous = state.blocks[index - 1];
    // Consecutive tool cards sit flush; every other block change gets a blank line.
    if (index > 0 && !(previous.kind === "tool" && block.kind === "tool")) lines.push("");
    lines.push(...blockLines(block, width, state, theme, { showExpandHint: index === latestTruncatableIndex }));
  });
  return lines;
}
