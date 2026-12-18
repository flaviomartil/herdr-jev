const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clipTerminalLine(
  text: string,
  width: number,
  ellipsis = "…",
  measure: (text: string) => number = (value) => Bun.stringWidth(value),
): string {
  if (width <= 0) return "";
  const parts = text.split(/(\x1b\[[0-9;:]*m)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = Bun.stripANSI(parts[i]!).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  }
  const clean = parts.join("");
  if (measure(clean) <= width) return clean;
  const marker = measure(ellipsis) <= width ? ellipsis : "";
  let remaining = width - measure(marker);
  const plain = Bun.stripANSI(clean);
  let keep = 0;
  for (const { segment } of graphemes.segment(plain)) {
    const cells = measure(segment);
    if (cells > remaining) break;
    remaining -= cells;
    keep += segment.length;
  }
  const prefix = (length: number) => {
    let result = "";
    let styled = false;
    for (const [index, part] of parts.entries()) {
      if (length === 0) break;
      if (index % 2 === 1) {
        result += part;
        styled = true;
        continue;
      }
      result += part.slice(0, length);
      if (length < part.length) break;
      length -= part.length;
    }
    return result + (styled ? "\x1b[0m" : "") + marker;
  };
  let clipped = prefix(keep);
  if (measure(clipped) <= width) return clipped;
  const segments = graphemes.segment(plain);
  while (keep > 0 && measure(clipped) > width) {
    keep = segments.containing(keep - 1)?.index ?? 0;
    clipped = prefix(keep);
  }
  return clipped;
}
