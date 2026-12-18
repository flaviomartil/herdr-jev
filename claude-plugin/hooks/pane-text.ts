export function clampLines(text: string, width: number, maxLines: number): string[] {
  const room = Math.max(1, width)
  const limit = Math.max(1, maxLines)
  const words = text.split(/\s+/).filter(word => word !== '')
  if (words.length === 0) return []
  const lines: string[] = []
  let current = ''
  let overflow = false
  const push = (line: string): boolean => {
    if (lines.length >= limit) {
      overflow = true
      return false
    }
    lines.push(line)
    return true
  }
  for (const word of words) {
    let rest = word
    while (rest.length > room) {
      if (current !== '') {
        if (!push(current)) break
        current = ''
      }
      if (!push(rest.slice(0, room))) break
      rest = rest.slice(room)
    }
    if (overflow) break
    if (current === '') current = rest
    else if (current.length + 1 + rest.length <= room) current = `${current} ${rest}`
    else {
      if (!push(current)) break
      current = rest
    }
  }
  if (!overflow && current !== '' && !push(current)) overflow = true
  if (overflow) {
    const last = lines[lines.length - 1] ?? ''
    lines[lines.length - 1] = last.length >= room ? `${last.slice(0, Math.max(0, room - 1))}…` : `${last}…`
  }
  return lines
}

export function compactElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, '0')}m`
}
