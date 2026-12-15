const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clipTerminalLine(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  const parts = text.split(/(\x1b\[[0-9;:]*m)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = Bun.stripANSI(parts[i]!).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  }
  const clean = parts.join("");
  if (Bun.stringWidth(clean) <= width) return clean;
  let remaining = width - 1;
  let result = "";
  let styled = false;
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) {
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
