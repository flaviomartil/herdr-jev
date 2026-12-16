const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clipTerminalLine(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  const parts = text.split(/(\x1b\[[0-9;:]*m)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = Bun.stripANSI(parts[i]!).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  }
  const clean = parts.join("");
  if (Bun.stringWidth(clean) <= width) return clean;
  const marker = Bun.stringWidth(ellipsis) <= width ? ellipsis : "";
  let remaining = width - Bun.stringWidth(marker);
  const plain = Bun.stripANSI(clean);
  let keep = 0;
  for (const { segment } of graphemes.segment(plain)) {
    const cells = Bun.stringWidth(segment);
    if (cells > remaining) break;
    remaining -= cells;
    keep += segment.length;
  }
  let result = "";
  let styled = false;
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) {
      result += part;
      styled = true;
      continue;
    }
    result += part.slice(0, keep);
    if (part.length > keep) break;
    keep -= part.length;
  }
  const clipped = result + marker + (styled ? "\x1b[0m" : "");
  if (Bun.stringWidth(clipped) <= width) return clipped;
  const visible = Bun.stripANSI(result);
  const segments = graphemes.segment(visible);
  let end = visible.length;
  while (end > 0 && Bun.stringWidth(visible.slice(0, end) + marker) > width) {
    end = segments.containing(end - 1)?.index ?? 0;
  }
  return visible.slice(0, end) + marker;
}
