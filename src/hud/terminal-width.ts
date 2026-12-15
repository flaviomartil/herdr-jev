const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clipTerminalLine(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  if (Bun.stringWidth(text) <= width) return text;
  let remaining = width - 1;
  let result = "";
  let styled = false;
  for (const part of text.split(/(\x1b\[[0-9;:]*m)/)) {
    if (part.startsWith("\x1b[")) {
      result += part;
      styled = true;
      continue;
    }
    for (const { segment } of graphemes.segment(part)) {
      const cells = Bun.stringWidth(segment);
      if (cells > remaining) return result + ellipsis + (styled ? "\x1b[0m" : "");
      result += segment;
      remaining -= cells;
    }
  }
  return result;
}
