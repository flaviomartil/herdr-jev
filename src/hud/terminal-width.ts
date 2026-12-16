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
  const prefix = (length: number) => {
    let result = "";
    let styled = false;
    for (const [index, part] of parts.entries()) {
      if (length === 0) {
        if (styled && /^\x1b\[(?:0*|28)m$/.test(part)) {
          result += part;
          styled = part === "\x1b[28m";
        }
        break;
      }
      if (index % 2 === 1) {
        result += part;
        styled = true;
        continue;
      }
      result += part.slice(0, length);
      if (length < part.length) break;
      length -= part.length;
    }
    return result + marker + (styled ? "\x1b[0m" : "");
  };
  let clipped = prefix(keep);
  if (Bun.stringWidth(clipped) <= width) return clipped;
  const segments = graphemes.segment(plain);
  while (keep > 0 && Bun.stringWidth(clipped) > width) {
    keep = segments.containing(keep - 1)?.index ?? 0;
    clipped = prefix(keep);
  }
  return clipped;
}
