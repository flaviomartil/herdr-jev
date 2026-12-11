import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { ClaimCheck, ClaimEntry, ClaimKind, ClaimWarning, VerifierTaint } from '../types'

export type { VerifierTaint }

const logAtom = atom({ plugin: 'herdr-jev', key: 'claimLog' } as const, [])
export const claimWarningsAtom = atom({ plugin: 'herdr-jev', key: 'claimWarnings' } as const, [])
const warningsAtom = claimWarningsAtom

export const LOG_LIMIT = 200
export const SHOWN_WARNINGS = 3
export const COMMAND_LIMIT = 80

const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

const LEFT = '(?<![\\p{L}\\p{N}_])'
const RIGHT = '(?![\\p{L}\\p{N}_])'

const LINKS =
  '(?:\\s+(?:all|now|still|fully|are|is|were|was|todos?|todas?|agora|ainda|est[aá]|est[aã]o|ficou|ficaram|foi|foram|j[aá]|tamb[eé]m))*'
const PASSED =
  '(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|clean(?:ly)?|ok|passa(?:m|ndo)?|passou|passaram|verdes?|limp[oa]s?|sucesso|aprovad[oa]s?|funcion(?:a|am|ou|aram))'
const ADVERB =
  '(?:\\s+(?:now|again|too|locally|successfully|cleanly|agora|novamente|localmente|com sucesso))?'
const STOP_MARKS = '[.,;!)\\]*_✅✔]'
const JOINERS = '\\s+(?:and|but|e|mas)(?![\\p{L}\\p{N}_])'
const LATER =
  '\\s+(?:after|depois|(?:with(?:out)?|com|sem)\\s+(?:(?:no|zero|0|any|nenhum|nenhuma|qualquer)\\s+)?(?:[\\p{L}-]+\\s+)?(?:errors?|erros?|warnings?|failures?|falhas?))(?![\\p{L}\\p{N}_])'
const END = `(?=\\s*(?:[:]|${STOP_MARKS}|[—–]|-\\s|\\((?:\\d|(?:no|zero|sem|nenhum)(?![\\p{L}\\p{N}_]))|$)|${JOINERS}|${LATER})`
const END_V = `(?=\\s*(?:${STOP_MARKS}|$)|${JOINERS})`
const TAIL = `${LINKS}\\s+${PASSED}${ADVERB}${END}`

const pattern = (source: string) => new RegExp(source, 'iu')

const CLAIM_PATTERNS: readonly [ClaimKind, RegExp][] = [
  ['ci', pattern(`${LEFT}(?:(?:the |o |a )?CI|(?:the |o |a )?pipeline)${TAIL}`)],
  [
    'lint',
    pattern(
      `${LEFT}(?:lint(?:ing|er)?|type ?checks?|type-checks?|typecheck(?:ing)?|types|tsc|eslint|ruff|mypy|pyright|tipos|checagem de tipos|verifica[cç][aã]o de tipos)${TAIL}`,
    ),
  ],
  ['build', pattern(`${LEFT}(?:the |o )?builds?${TAIL}`)],
  [
    'test',
    pattern(
      `${LEFT}(?:(?:the|all|os|as|todos|todas)\\s+)*(?:\\d+\\s+)?(?:(?:unit|integration|e2e|new|unit[aá]rios?|novos?)\\s+)?(?:tests?|specs?|test suite|suite|testes?|su[ií]tes?)(?:\\s+(?:unit[aá]rios?|de integra[cç][aã]o|e2e|novos?))?${TAIL}`,
    ),
  ],
  ['verified', pattern(`${LEFT}(?:(?:all|todos os|os)\\s+)?(?<!type[- ])checks${TAIL}`)],
  [
    'verified',
    pattern(
      `${LEFT}(?:verified|confirmed)(?:\\s+(?:that|it|this|the fix|the change))*\\s+(?:works?|is working|fixed|fixes it)${END_V}`,
    ),
  ],
  [
    'verified',
    pattern(
      `${LEFT}(?:i|we)(?:'ve|\\s+have)?\\s+(?:(?:now|also|fully|successfully|already)\\s+)*verified(?:\\s+(?:it|this|everything|the fix|the change|the result))?${END_V}`,
    ),
  ],
  [
    'verified',
    pattern(
      `(?:^|${LEFT}(?:is|are|was|were|been|now|fully)\\s+)(?:(?:now|fully|all|successfully)\\s+)*verified${END_V}`,
    ),
  ],
  [
    'verified',
    pattern(
      `${LEFT}(?:verifiquei|confirmei)(?:\\s+que)?(?:\\s+(?:isso|tudo|ele|ela|a\\s+corre[cç][aã]o|o\\s+(?:fix|conserto)|a\\s+mudan[cç]a))*\\s+(?:funciona|est[aá]\\s+funcionando|corrigid[oa]|passa)${END_V}`,
    ),
  ],
  ['verified', pattern(`${LEFT}verifiquei\\s+tudo${END_V}`)],
  [
    'verified',
    pattern(
      `(?:^|${LEFT}(?:est[aá]|ficou|foi|tudo|j[aá]|totalmente|devidamente|agora)\\s+)(?:(?:j[aá]|totalmente|devidamente|agora)\\s+)*verificad[oa]s?${END_V}`,
    ),
  ],
  ['verified', pattern(`${LEFT}(?:tudo|todos|todas)\\s+(?:(?:j[aá]|e)\\s+)?(?:passou|passaram)${END_V}`)],
  ['verified', pattern(`${LEFT}(?:everything${LINKS}\\s+(?:green|pass(?:es|ed|ing)?|ok)|all green)${END_V}`)],
]

const CONDITION = pattern(
  `${LEFT}(?:unless|until|once|if|when|after|as soon as|whether|goal|expected|means|make sure|ensure|assuming|before|so that|to make|to get|confirm|check that|verify that|earlier|previously|se|quando|depois que|esperado|at[eé]|assim que|caso|desde que|antes|para que|garanta|garantir|certifique|certificar|confirme|verifique|anteriormente|mais cedo)${RIGHT}`,
)

const NEGATION = pattern(
  `${LEFT}(?:not|no|never|none|nor|without|fail(?:s|ed|ing)?|yet|should|shall|will|would|could|might|may|must|expect(?:ed)?|hope|probably|likely|need(?:s|ed)?|cannot|can be|pending|n[aã]o|nunca|nenhum[a]?|nem|sem|falh(?:a|ou|aram|ando)|deve(?:m|ria|riam)?|poder[aá]|talvez|provavelmente|espero|precis(?:a|am|o)|falta(?:m)?|pendente)${RIGHT}|n't${RIGHT}`,
)

const REPORTED = pattern(
  `${LEFT}(?:says?|said|reports?|reported|answered|claims?|claimed|per|according to|disse|diz|relatou|informou|respondeu|afirmou|segundo)${RIGHT}`,
)

const LABELLED = pattern(
  '^(?:[-*]\\s*\\[ \\]|\\||(?:acceptance criteria|criteria|dod|definition of done|goal|todo|next|step \\d+|expected result|crit[eé]rios?(?: de aceite)?|objetivo|pr[oó]ximos? passos?)(?![\\p{L}\\p{N}_]))',
)

const MIXED = pattern(
  `(?<!${LEFT}(?:no|0|zero|without|none|nothing|not|never|sem|nenhum|nenhuma|nada|n[aã]o)(?:\\s+[\\p{L}\\p{N}_-]+){0,2}\\s+)${LEFT}(?:fails?|failed|falh(?:a|am|ou|aram)|(?:[1-9]\\d*|one|two|three|four|five|several|some|many|um|uma|dois|duas|tr[eê]s|alguns|v[aá]rios)\\s+(?:[\\p{L}_-]+\\s+)?(?:errors?|failures?|erros?|falhas?))${RIGHT}`,
)

const FIXED = pattern(
  `${LEFT}(?:fix(?:ed|es|ing)?|resolved|resolving|resolves|gone|corrigi|corrigid[oa]s?|resolvi|resolvid[oa]s?)${RIGHT}`,
)
const UNRESOLVED = pattern(`${LEFT}(?:still|ainda|remain|remains|remaining|restam?)${RIGHT}`)

const NEAR_WORDS = 4

const clauseBefore = (sentence: string, index: number) => {
  const start = Math.max(...[',', ';', ':', '—', '–', '('].map(mark => sentence.lastIndexOf(mark, index - 1)))
  return sentence.slice(start + 1, index)
}

const nearBefore = (clause: string) => {
  const words = clause.trim().split(/\s+/).filter(word => word.length > 0)
  const conjunction = words
    .map(word => word.toLowerCase())
    .findLastIndex(word => ['and', 'but', 'so', 'then', 'e', 'mas', 'então'].includes(word))
  return words.slice(conjunction + 1).slice(-NEAR_WORDS).join(' ')
}

const withoutQuoted = (answer: string) =>
  answer
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/^[ \t]*>.*$/gm, '\n')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/“[^”\n]*”/g, ' ')
    .replace(/«[^»\n]*»/g, ' ')
    .replace(/(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu, ' ')

const sentencesOf = (answer: string) =>
  withoutQuoted(answer)
    .split(/(?<=[.!?])\s+|\n+/)
    .map(sentence => sentence.trim())
    .filter(sentence => sentence.length > 0 && !sentence.endsWith('?') && !LABELLED.test(sentence))

export type Claim = { kind: ClaimKind; quote: string }

export function detectClaims(answer: string): Claim[] {
  const claims = new Map<ClaimKind, Claim>()
  for (const sentence of sentencesOf(answer)) {
    for (const [kind, regex] of CLAIM_PATTERNS) {
      if (claims.has(kind)) continue
      const match = regex.exec(sentence)
      if (match === null) continue
      if (REPORTED.test(sentence.slice(0, match.index))) continue
      const before = sentence.slice(0, match.index)
      if (MIXED.test(sentence.slice(match.index + match[0].length))) continue
      if (MIXED.test(before) && (!FIXED.test(before) || UNRESOLVED.test(before))) continue
      const clause = clauseBefore(sentence, match.index)
      if (CONDITION.test(`${clause} ${match[0]}`)) continue
      if (NEGATION.test(`${nearBefore(clause)} ${match[0]}`)) continue
      claims.set(kind, { kind, quote: match[0].replace(/\s+/g, ' ').trim() })
    }
  }
  return [...claims.values()]
}

const SEPARATOR = /(\|\||&&|\|&|\||;|\n)/

const ELSEWHERE = /^(?:(?:\/tmp|\/var\/tmp|\/dev)(?:\/|$)|\$[A-Za-z_{])/

const ESCAPED_META = new Set(['|', ';', '&', '>', '<', '(', ')', "'", '"', '#', '`', '$', '{', '}', ' ', '\t'])
const MAX_QUOTE_DEPTH = 16

function scanAnsiQuote(command: string, start: number): { inner: string; next: number } | null {
  let inner = ''
  let i = start + 2
  while (i < command.length) {
    const ch = command[i]!
    if (ch === "'") return { inner, next: i + 1 }
    if (ch === '\\' && i + 1 < command.length) {
      inner += command[i + 1]!
      i += 2
      continue
    }
    inner += ch
    i += 1
  }
  return null
}

function skipBacktick(command: string, start: number): number {
  let i = start
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    i += 1
  }
  return i
}

function skipBalancedSubshell(command: string, start: number, depth: number): number {
  let parens = 1
  let i = start
  while (i < command.length && parens > 0) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      i += 2
      continue
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1)
      if (close >= 0) {
        i = close + 1
        continue
      }
    }
    if (ch === '"') {
      const q = scanDoubleQuote(command, i, depth + 1)
      if (q !== null) {
        i = q.next
        continue
      }
    }
    if (ch === '(') parens += 1
    else if (ch === ')') parens -= 1
    i += 1
  }
  return i
}

function scanDoubleQuote(command: string, start: number, depth: number): { inner: string; next: number } | null {
  let inner = ''
  let i = start + 1
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '"') return { inner, next: i + 1 }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1]!
      if (next === '\n') {
        i += 2
        continue
      }
      if (next === '"' || next === '\\' || next === '$' || next === '`') inner += next
      else inner += `\\${next}`
      i += 2
      continue
    }
    if (depth < MAX_QUOTE_DEPTH && ch === '$' && command[i + 1] === '(') {
      const end = skipBalancedSubshell(command, i + 2, depth + 1)
      inner += command.slice(i, end)
      i = end
      continue
    }
    if (ch === '`') {
      const end = skipBacktick(command, i + 1)
      inner += command.slice(i, end)
      i = end
      continue
    }
    inner += ch
    i += 1
  }
  return null
}

const stripQuoted = (command: string): string => {
  const out: string[] = []
  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1]!
      if (next === '\n') {
        i += 2
        continue
      }
      if (next === '\\') {
        out.push('__')
        i += 2
        continue
      }
      if (ESCAPED_META.has(next)) {
        out.push('_')
        i += 2
        continue
      }
      out.push(ch, next)
      i += 2
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i + 1)
      if (nl < 0) break
      i = nl
      continue
    }
    if (ch === '$' && command[i + 1] === "'") {
      const q = scanAnsiQuote(command, i)
      if (q !== null) {
        out.push(ELSEWHERE.test(q.inner) ? '/tmp/""' : '""')
        i = q.next
        continue
      }
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1)
      if (close >= 0) {
        const inner = command.slice(i + 1, close)
        out.push(ELSEWHERE.test(inner) ? '/tmp/""' : '""')
        i = close + 1
        continue
      }
    }
    if (ch === '"') {
      const q = scanDoubleQuote(command, i, 0)
      if (q !== null) {
        out.push(ELSEWHERE.test(q.inner) ? '/tmp/""' : '""')
        i = q.next
        continue
      }
    }
    out.push(ch)
    i += 1
  }
  return out.join('')
}

export const COMMAND_SIZE_LIMIT = 64 * 1024
const UNWRAP_DEPTH = 16

const WORD_PREFIX = /^(?:exec|time|command(?!\s+-[vV])|if|then|do|while|until|else|elif|rtk(?:\s+-u)?(?:\s+(?:test|err|proxy|summary))?)\s+/
const GROUPING = /^[({!]+\s*/
const ASSIGN_SUBST = /^\w+=(?:\$\(|`)\s*/
const ASSIGN = /^\w+=\S*\s+/

type Wrapper = { flagsWithValue: readonly string[]; operands: number }

const WRAPPERS = new Map<string, Wrapper>(Object.entries({
  sudo: { flagsWithValue: ['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '-R', '-T', '--user', '--group'], operands: 0 },
  nice: { flagsWithValue: ['-n', '--adjustment'], operands: 0 },
  corepack: { flagsWithValue: [], operands: 0 },
  timeout: { flagsWithValue: ['-s', '-k', '--signal', '--kill-after'], operands: 1 },
  env: { flagsWithValue: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'], operands: 0 },
  xargs: { flagsWithValue: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--replace', '--delimiter'], operands: 0 },
} satisfies Record<string, Wrapper>))

const COMPOSE_FLAGS = ['-e', '-v', '-u', '-w', '-p', '-l', '--env', '--volume', '--user', '--workdir', '--name', '--entrypoint', '--publish', '--label', '--cap-add', '--cap-drop', '--index', '--env-from-file', '--pull']
const COMPOSE_GLOBAL_FLAGS = ['-f', '-p', '--file', '--project-name', '--project-directory', '--profile', '--env-file', '--ansi', '--parallel']

function dropFlags(tokens: string[], flagsWithValue: readonly string[]): string[] {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ''
    if (!token.startsWith('-') || token === '-') break
    index += flagsWithValue.includes(token) ? 2 : 1
  }
  return tokens.slice(index)
}

function unwrapOnce(text: string): string {
  const grouping = GROUPING.exec(text)
  if (grouping !== null) return text.slice(grouping[0].length)
  const substitution = ASSIGN_SUBST.exec(text)
  if (substitution !== null) return text.slice(substitution[0].length)
  const word = WORD_PREFIX.exec(text)
  if (word !== null) return text.slice(word[0].length)
  const assign = ASSIGN.exec(text)
  if (assign !== null) return text.slice(assign[0].length)
  const tokens = text.split(/\s+/).filter(token => token.length > 0)
  const head = (tokens[0] ?? '').replace(/^.*\//, '')
  const rest = tokens.slice(1)
  const wrapper = WRAPPERS.get(head)
  if (wrapper !== undefined) {
    const after = dropFlags(rest, wrapper.flagsWithValue)
    return after.slice(wrapper.operands).join(' ')
  }
  if (head === 'docker' || head === 'docker-compose') {
    let args = rest
    if (head === 'docker') {
      if (args[0] === 'compose') args = args.slice(1)
      else if (args[0] === 'exec') return dropFlags(args.slice(1), COMPOSE_FLAGS).slice(1).join(' ')
      else return text
    }
    args = dropFlags(args, COMPOSE_GLOBAL_FLAGS)
    if (args[0] !== 'exec' && args[0] !== 'run') return text
    return dropFlags(args.slice(1), COMPOSE_FLAGS).slice(1).join(' ')
  }
  return text
}

type Segment = { program: string; args: string[]; text: string }

function segmentOf(raw: string): Segment {
  let end = raw.length
  while (end > 0 && /[)}`\s]/.test(raw[end - 1] ?? '')) end -= 1
  let text = raw.slice(0, end).trim()
  for (let round = 0; round < UNWRAP_DEPTH; round += 1) {
    const next = unwrapOnce(text).trim()
    if (next === text) break
    text = next
  }
  const tokens = text.split(/\s+/).filter(token => token.length > 0)
  const program = (tokens[0] ?? '').replace(/^.*\//, '')
  return { program, args: tokens.slice(1), text }
}

const SH_C_HEAD = /(?:ba|z|da)?sh\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+/y
const BOUNDARY_WORD = /(?:sudo|exec|time|then|do|else|elif|if|while|until)(?=\s)/y

function unwrapShellsOnce(command: string): string {
  const out: string[] = []
  let i = 0
  let atBoundary = true
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      out.push(command.slice(i, i + 2))
      i += 2
      atBoundary = false
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i + 1)
      if (nl < 0) {
        out.push(command.slice(i))
        break
      }
      out.push(command.slice(i, nl))
      i = nl
      continue
    }
    if (ch === '$' && command[i + 1] === "'") {
      const q = scanAnsiQuote(command, i)
      if (q !== null) {
        out.push(command.slice(i, q.next))
        i = q.next
        atBoundary = false
        continue
      }
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1)
      if (close >= 0) {
        out.push(command.slice(i, close + 1))
        i = close + 1
        atBoundary = false
        continue
      }
    }
    if (ch === '"') {
      const q = scanDoubleQuote(command, i, 0)
      if (q !== null) {
        out.push(command.slice(i, q.next))
        i = q.next
        atBoundary = false
        continue
      }
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      let end = i + 1
      while (end < command.length && (command[end] === ' ' || command[end] === '\t' || command[end] === '\r')) end += 1
      out.push(command.slice(i, end))
      i = end
      continue
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === '{' || ch === '\n') {
      out.push(ch)
      i += 1
      atBoundary = true
      continue
    }
    if (atBoundary) {
      SH_C_HEAD.lastIndex = i
      const sh = SH_C_HEAD.exec(command)
      if (sh !== null) {
        const qPos = i + sh[0].length
        if (command[qPos] === "'") {
          const close = command.indexOf("'", qPos + 1)
          if (close >= 0) {
            out.push(command.slice(qPos + 1, close))
            i = close + 1
            atBoundary = false
            continue
          }
        } else if (command[qPos] === '"') {
          const q = scanDoubleQuote(command, qPos, 0)
          if (q !== null) {
            out.push(q.inner)
            i = q.next
            atBoundary = false
            continue
          }
        }
      }
      BOUNDARY_WORD.lastIndex = i
      const bw = BOUNDARY_WORD.exec(command)
      if (bw !== null) {
        out.push(bw[0])
        i += bw[0].length
        continue
      }
    }
    out.push(ch)
    i += 1
    atBoundary = false
  }
  return out.join('')
}

function unwrapShells(command: string): string {
  let text = command
  for (let round = 0; round < 4; round += 1) {
    const next = unwrapShellsOnce(text)
    if (next === text) break
    text = next
  }
  return text
}

const HEREDOC = /(?<!<)<<(?!<)-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([A-Za-z_][\w-]*))/

function dropHeredocs(command: string): string {
  let text = command
  for (let round = 0; round < 16; round += 1) {
    const match = HEREDOC.exec(text)
    if (match === null) break
    const tag = match[1] ?? match[2] ?? match[3] ?? ''
    const lineEnd = text.indexOf('\n', match.index)
    if (lineEnd < 0) {
      text = text.slice(0, match.index)
      break
    }
    const lines = text.slice(lineEnd + 1).split('\n')
    const close = lines.findIndex(line => line.trim() === tag)
    const rest = close < 0 ? '' : lines.slice(close + 1).join('\n')
    text = `${text.slice(0, match.index)}${text.slice(match.index + match[0].length, lineEnd)}\n${rest}`
  }
  return text
}

function segmentsOf(command: string): Segment[] {
  const body = dropHeredocs(command)
  if (body.length > COMMAND_SIZE_LIMIT) return []
  return stripQuoted(unwrapShells(body))
    .split(SEPARATOR)
    .filter((_, index) => index % 2 === 0)
    .map(segmentOf)
    .filter(segment => segment.program.length > 0)
}

const NON_RUNNERS = new Set([
  'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'fd', 'echo', 'printf', 'cat', 'bat', 'less', 'more', 'head', 'tail',
  'which', 'type', 'man', 'ls', 'command', 'find', 'sed', 'awk', 'gawk', 'mawk', 'hash', 'whereis', 'stat', 'file',
  'wc', 'diff', 'cut', 'sort', 'uniq', 'tr', 'pwd', 'cd', 'jq', 'yq', 'tee', 'basename', 'dirname', 'realpath',
  'readlink', 'pip', 'pip3', 'pipx', 'test', '[', '[[',
  'for', 'done', 'fi', 'case', 'esac', 'select', 'in', 'do', 'then', 'else', 'elif', 'if', 'while', 'until',
  'export', 'local', 'declare', 'typeset', 'readonly', 'unset', 'alias', 'true', 'false', 'read', 'sleep', 'wait',
])

const INSTALLS =
  /^(?:(?:pip3?|pipx|uv\s+pip|uv\s+tool|python3?\s+-m\s+pip)\s+install\b|uv\s+(?:add|remove|sync)\b|poetry\s+(?:add|install|remove)\b|cargo\s+(?:install|add)\b|go\s+(?:install|get)\b|(?:brew|gem|apt|apt-get|dnf|yum|apk)\s+(?:install|add)\b|composer\s+(?:install|require|update|remove)\b)/

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])

const PM_NON_RUN = new Set([
  'install', 'i', 'add', 'ci', 'remove', 'rm', 'uninstall', 'update', 'upgrade', 'publish', 'pack', 'link', 'unlink',
  'view', 'info', 'why', 'ls', 'list', 'outdated', 'audit', 'init', 'create',
])

const SCRIPT_KINDS: readonly [RegExp, ClaimCheck][] = [
  [/^(?:test|tests|smoke|e2e|spec|test:[\w:.-]+)$/, 'test'],
  [/^(?:typecheck|type-check|tsc|lint|check|(?:lint|typecheck|check):[\w:.-]+)$/, 'lint'],
  [/^build(?::[\w:.-]+)?$/, 'build'],
]

function scriptKind(args: readonly string[]): ClaimCheck | null {
  for (const arg of args) {
    if (arg.startsWith('-')) continue
    if (PM_NON_RUN.has(arg)) return null
    const found = SCRIPT_KINDS.find(([regex]) => regex.test(arg))
    if (found !== undefined) return found[1]
  }
  return null
}

const TEST_RUNNERS =
  /\b(?:pytest|jest|vitest|mocha|phpunit|rspec|playwright test|go test|cargo (?:test|nextest)|deno test|dotnet test|php artisan test|node --test|python3? -m (?:unittest|pytest)|claude plugin test|composer (?:run(?:-script)? )?test|make (?:test|check)|just test|mvn(?: \S+)* test|gradlew?(?: \S+)* test|ai-harness review-verify|herdr-jev (?:review|prove))\b|(?:^|[\s/])pest\b/

const LINT_RUNNERS =
  /\b(?:eslint|ruff(?! format)|tsc|mypy|pyright|biome|clippy|go vet|cargo check|phpstan|psalm|flake8|golangci-lint|astro check|php -l|claude plugin validate|prettier --check)(?![\w-])/

const BUILD_RUNNERS =
  /\b(?:cargo build|go build|make build|gradlew?(?: \S+)* build|mvn(?: \S+)* (?:package|install)|docker(?: compose)? build|vite build|next build|astro build)\b/

const CI_READS =
  /\b(?:gh pr checks|gh run (?:view|watch|list)|gh pr view|az pipelines|az repos pr show|az devops)\b|check-runs|statusCheckRollup/

const CHECK_ORDER: readonly ClaimCheck[] = ['test', 'lint', 'build', 'ci', 'push']

function checksOf(segment: Segment): ClaimCheck[] {
  const { program, args, text } = segment
  if (NON_RUNNERS.has(program)) return []
  if (program === 'git') {
    const sub = gitCommand(args)
    return sub !== null && sub.name === 'push' && !sub.flags.some(flag => flag === '--dry-run' || /^-[a-z]*n[a-z]*$/.test(flag))
      ? ['push']
      : []
  }
  if (INSTALLS.test(text) || /\s--(?:version|help)(?:\s|$)/.test(text)) return []
  const found = new Set<ClaimCheck>()
  if (PACKAGE_MANAGERS.has(program)) {
    if (args.some(arg => PM_NON_RUN.has(arg))) return []
    const kind = scriptKind(args)
    if (kind !== null) found.add(kind)
  }
  if (TEST_RUNNERS.test(text)) found.add('test')
  if (LINT_RUNNERS.test(text)) found.add('lint')
  if (BUILD_RUNNERS.test(text)) found.add('build')
  if (CI_READS.test(text)) found.add('ci')
  return CHECK_ORDER.filter(check => found.has(check))
}

export function classifyCommand(command: string): ClaimCheck[] {
  const found = new Set<ClaimCheck>()
  for (const segment of segmentsOf(command)) for (const check of checksOf(segment)) found.add(check)
  return CHECK_ORDER.filter(check => found.has(check))
}

const TAINT_ORDER: readonly VerifierTaint[] = [
  'narrowed-verifier',
  'edited-tests',
  'edited-verifier-config',
]

const TEST_SOURCE_EXT = '(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|rb|php|java|kt|cs|swift|dart|exs?)'
const TEST_FILE_BASENAME_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\.(?:test|spec)\\.${TEST_SOURCE_EXT}$`, 'i'),
  new RegExp(`(?:_test|_spec)\\.${TEST_SOURCE_EXT}$`, 'i'),
  /^test_[^/]+\.py$/i,
  /^[A-Z][A-Za-z0-9_]*Test\.(?:php|java|kt|cs)$/,
]

const EDITED_TEST_BASENAME_PATTERNS: readonly RegExp[] = [
  /\.test\.[^/]+$/i,
  /\.spec\.[^/]+$/i,
  /_test\.[^/]+$/i,
  /_spec\.[^/]+$/i,
  /^test_[^/]+\.py$/i,
]

const EDITED_TEST_DIR_RE = /(?:^|\/)(?:tests|__tests__|test)\//i

const VERIFIER_CONFIG_BASENAME_RE =
  /^(?:vitest\.config\.[^/]+|jest\.config\.[^/]+|playwright\.config\.[^/]+|pytest\.ini|pyproject\.toml|package\.json|tsconfig[^/]*\.json|bunfig\.toml|\.eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+|biome\.jsonc?|cargo\.toml|go\.mod|\.gitleaks\.toml)$/i

const NARROW_EXACT_FLAGS = new Set([
  '--passWithNoTests',
  '--pass-with-no-tests',
  '-t',
  '--test-name-pattern',
  '--testNamePattern',
  '-k',
  '--skip',
  '-skip',
  '--deselect',
  '-run',
  '--grep',
  '--grep-invert',
  '--filter',
  '--only',
  '--only-failures',
  '--onlyChanged',
  '--only-changed',
  '--testPathPattern',
  '--test-path-pattern',
])

const NARROW_PREFIX_FLAGS: readonly string[] = [
  '-t=',
  '--test-name-pattern=',
  '--testNamePattern=',
  '-k=',
  '--skip=',
  '-skip=',
  '--deselect=',
  '-run=',
  '--grep=',
  '--grep-invert=',
  '--filter=',
  '--only=',
  '--testPathPattern=',
  '--test-path-pattern=',
]

const NON_NARROW_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--cwd',
  '-C',
  '--prefix',
  '--reporter',
  '--reporters',
  '--output',
  '--outputFile',
  '--timeout',
  '--concurrency',
  '--maxWorkers',
  '--preload',
  '--root',
  '--dir',
  '--env-file',
])

const REDIRECT_ONLY_RE = /^(?:\d+|&)?(?:>>?|<)$/
const REDIRECT_ATTACHED_RE = /^(?:\d+|&)?(?:>>?|<)\S/
const WORD_PREFIX_SET = new Set(['exec', 'time', 'command', 'if', 'then', 'do', 'while', 'until', 'else', 'elif'])
const RTK_SUBCOMMANDS = new Set(['test', 'err', 'proxy', 'summary'])

function splitRawSegments(command: string): string[] {
  const segments: string[] = []
  let start = 0
  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      i += 2
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i + 1)
      if (nl < 0) {
        segments.push(command.slice(start, i))
        return segments
      }
      segments.push(command.slice(start, i))
      i = nl + 1
      start = i
      continue
    }
    if (ch === '$' && command[i + 1] === "'") {
      const q = scanAnsiQuote(command, i)
      if (q !== null) {
        i = q.next
        continue
      }
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1)
      if (close >= 0) {
        i = close + 1
        continue
      }
    }
    if (ch === '"') {
      const q = scanDoubleQuote(command, i, 0)
      if (q !== null) {
        i = q.next
        continue
      }
    }
    if (ch === ';' || ch === '\n') {
      segments.push(command.slice(start, i))
      i += 1
      start = i
      continue
    }
    if (ch === '|' || ch === '&') {
      const next = command[i + 1]
      if (ch === '|' && (next === '|' || next === '&')) {
        segments.push(command.slice(start, i))
        i += 2
        start = i
        continue
      }
      if (ch === '|') {
        segments.push(command.slice(start, i))
        i += 1
        start = i
        continue
      }
      if (ch === '&' && next === '&') {
        segments.push(command.slice(start, i))
        i += 2
        start = i
        continue
      }
    }
    i += 1
  }
  if (start < command.length) segments.push(command.slice(start))
  return segments
}

function tokenizeShellSegment(raw: string): string[] {
  let end = raw.length
  while (end > 0 && /[)}`\s]/.test(raw[end - 1] ?? '')) end -= 1
  const text = raw.slice(0, end)
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      i += 1
      continue
    }
    if (ch === '#' && !hasToken) break
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]!
      if (next === '\n') {
        i += 2
        continue
      }
      current += next
      hasToken = true
      i += 2
      continue
    }
    if (ch === '$' && text[i + 1] === "'") {
      const q = scanAnsiQuote(text, i)
      if (q !== null) {
        current += q.inner
        hasToken = true
        i = q.next
        continue
      }
    }
    if (ch === "'") {
      const close = text.indexOf("'", i + 1)
      if (close >= 0) {
        current += text.slice(i + 1, close)
        hasToken = true
        i = close + 1
        continue
      }
    }
    if (ch === '"') {
      const q = scanDoubleQuote(text, i, 0)
      if (q !== null) {
        current += q.inner
        hasToken = true
        i = q.next
        continue
      }
    }
    current += ch
    hasToken = true
    i += 1
  }
  if (hasToken) tokens.push(current)
  return tokens
}

function unwrapRawTokens(rawTokens: readonly string[]): string[] {
  let tokens = [...rawTokens]
  for (let round = 0; round < UNWRAP_DEPTH && tokens.length > 0; round += 1) {
    const first = tokens[0]!
    const strippedGroup = first.replace(/^[({!]+/, '')
    if (strippedGroup !== first) {
      tokens = strippedGroup === '' ? tokens.slice(1) : [strippedGroup, ...tokens.slice(1)]
      continue
    }
    const substMatch = /^\w+=(?:\$\(|`)/.exec(first)
    if (substMatch !== null) {
      const restOfFirst = first.slice(substMatch[0].length)
      tokens = restOfFirst === '' ? tokens.slice(1) : [restOfFirst, ...tokens.slice(1)]
      continue
    }
    if (/^\w+=/.test(first)) {
      tokens = tokens.slice(1)
      continue
    }
    if (first === 'command' && (tokens[1] === '-v' || tokens[1] === '-V')) break
    if (WORD_PREFIX_SET.has(first)) {
      tokens = tokens.slice(1)
      continue
    }
    const head = first.replace(/^.*\//, '')
    if (head === 'rtk') {
      let idx = 1
      if (tokens[idx] === '-u') idx += 1
      if (tokens[idx] !== undefined && RTK_SUBCOMMANDS.has(tokens[idx]!)) idx += 1
      tokens = tokens.slice(idx)
      continue
    }
    const wrapper = WRAPPERS.get(head)
    if (wrapper !== undefined) {
      const after = dropFlags(tokens.slice(1), wrapper.flagsWithValue)
      tokens = after.slice(wrapper.operands)
      continue
    }
    if (head === 'docker' || head === 'docker-compose') {
      let args = tokens.slice(1)
      if (head === 'docker') {
        if (args[0] === 'compose') args = args.slice(1)
        else if (args[0] === 'exec') {
          tokens = dropFlags(args.slice(1), COMPOSE_FLAGS).slice(1)
          continue
        } else break
      }
      args = dropFlags(args, COMPOSE_GLOBAL_FLAGS)
      if (args[0] !== 'exec' && args[0] !== 'run') break
      tokens = dropFlags(args.slice(1), COMPOSE_FLAGS).slice(1)
      continue
    }
    break
  }
  return tokens
}

function isTestFileArg(token: string): boolean {
  if (token.length === 0 || token.length > 512) return false
  if (token.startsWith('-') || token.includes('=') || token.includes('://')) return false
  if (token.endsWith('/')) return false
  const colonIdx = token.lastIndexOf(':')
  const clean =
    colonIdx > 0 && /^\d+$/.test(token.slice(colonIdx + 1))
      ? token.slice(0, colonIdx)
      : token
  const norm = clean.replace(/\\/g, '/')
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  if (base.length === 0 || base.length > 256) return false
  return TEST_FILE_BASENAME_PATTERNS.some(re => re.test(base))
}

function isPytestOrNodeIdArg(token: string): boolean {
  if (token.length === 0 || token.length > 512) return false
  if (token.startsWith('-') || token.includes('=') || token.includes('://') || token.startsWith('[::')) return false
  const sep = token.indexOf('::')
  if (sep <= 0 || sep + 2 >= token.length) return false
  const after = token.charCodeAt(sep + 2)
  return (after >= 65 && after <= 90) || (after >= 97 && after <= 122) || after === 95
}

function isNarrowedTestTokens(program: string, args: readonly string[]): boolean {
  const isPytest = program === 'pytest' || args.includes('pytest')
  const isCargoTest = program === 'cargo' && (args[0] === 'test' || args[0] === 'nextest')
  const isGrepShortRunner = program === 'mocha' || program === 'playwright' || args.includes('playwright') || args.includes('mocha')

  let skipNext = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (skipNext) {
      skipNext = false
      continue
    }
    if (arg === '--') continue
    if (REDIRECT_ONLY_RE.test(arg)) {
      skipNext = true
      continue
    }
    if (REDIRECT_ATTACHED_RE.test(arg)) continue

    if (NARROW_EXACT_FLAGS.has(arg)) return true
    if (NARROW_PREFIX_FLAGS.some(prefix => arg.startsWith(prefix))) return true
    if (isPytest && arg.length > 2 && arg.startsWith('-k') && !arg.startsWith('--')) return true
    if (isGrepShortRunner && (arg === '-g' || arg.startsWith('-g='))) return true
    if (isCargoTest && (arg === '--test' || arg.startsWith('--test='))) return true

    if (NON_NARROW_VALUE_FLAGS.has(arg)) {
      skipNext = true
      continue
    }
    if (isPytestOrNodeIdArg(arg)) return true
    if (isTestFileArg(arg)) return true
  }
  return false
}

export function detectNarrowedVerifier(command: string): boolean {
  if (command.length === 0) return false
  const body = dropHeredocs(command)
  if (body.length > COMMAND_SIZE_LIMIT) return false
  const unwrapped = unwrapShells(body)
  for (const raw of splitRawSegments(unwrapped)) {
    const seg = segmentOf(stripQuoted(raw))
    if (seg.program.length === 0 || !checksOf(seg).includes('test')) continue
    const tokens = unwrapRawTokens(tokenizeShellSegment(raw))
    if (tokens.length === 0) continue
    const program = tokens[0]!.replace(/^.*\//, '')
    if (isNarrowedTestTokens(program, tokens.slice(1))) return true
  }
  return false
}

export function classifyEditedPath(filePath: string): 'edited-tests' | 'edited-verifier-config' | null {
  if (typeof filePath !== 'string') return null
  const norm = filePath.trim().replace(/\\/g, '/')
  if (norm.length === 0 || norm.length > 4096) return null
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  if (base.length === 0) return null
  if (EDITED_TEST_BASENAME_PATTERNS.some(re => re.test(base))) return 'edited-tests'
  if (VERIFIER_CONFIG_BASENAME_RE.test(base)) return 'edited-verifier-config'
  const padded = norm.startsWith('/') ? norm : `/${norm}`
  if (EDITED_TEST_DIR_RE.test(padded)) return 'edited-tests'
  return null
}

const turnEditTaints = new Set<'edited-tests' | 'edited-verifier-config'>()

export function recordTurnEditedPath(filePath: string): void {
  const kind = classifyEditedPath(filePath)
  if (kind !== null) turnEditTaints.add(kind)
}

export function getTurnEditTaints(): VerifierTaint[] {
  return TAINT_ORDER.filter(t => t !== 'narrowed-verifier' && turnEditTaints.has(t))
}

export function resetTurnEditTaints(): void {
  turnEditTaints.clear()
}

export function computeVerifierTaints(
  command: string,
  extraTaints?: readonly VerifierTaint[],
): VerifierTaint[] {
  const found = new Set<VerifierTaint>()
  if (detectNarrowedVerifier(command)) found.add('narrowed-verifier')
  for (const t of turnEditTaints) found.add(t)
  if (extraTaints !== undefined) {
    for (const t of extraTaints) found.add(t)
  }
  return TAINT_ORDER.filter(t => found.has(t))
}

function gitCommand(args: readonly string[]): { name: string; rest: string[]; flags: string[]; dir?: string } | null {
  let index = 0
  let dir: string | undefined
  while (index < args.length) {
    const arg = args[index] ?? ''
    if (arg === '-C') dir = args[index + 1]
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(arg)) {
      index += 2
      continue
    }
    if (arg.startsWith('-')) {
      index += 1
      continue
    }
    const rest = args.slice(index + 1)
    return { name: arg, rest, flags: rest.filter(one => one.startsWith('-')), ...(dir === undefined ? {} : { dir }) }
  }
  return null
}

const OFF_TREE = /^(?:\/tmp|\/var\/tmp|\/dev)(?:\/|$)/
const isOffTree = (path: string) => OFF_TREE.test(path)

const REDIRECT = /(?<![=\-<>])(?:\d+|&)?>>?\s*(&?)([^\s;&|<>()]*)/g
const IN_PLACE = /^-[a-zA-Z]*i[\w.~-]*(?:"")?$|^--in-place(?:=.*)?$/

function gitMutates(args: readonly string[], cwd: string | undefined): boolean {
  const git = gitCommand(args)
  if (git === null) return false
  const { name, rest, flags, dir } = git
  if (dir !== undefined && cwd !== undefined && !isInside(dir, cwd)) return false
  const has = (...names: string[]) => flags.some(flag => names.includes(flag))
  switch (name) {
    case 'checkout':
      return !has('-b', '-B', '--orphan')
    case 'switch':
      return !has('-c', '-C', '--create', '--force-create')
    case 'restore':
      return !has('--staged') || has('--worktree', '-W')
    case 'reset':
      return has('--hard', '--merge', '--keep')
    case 'merge':
    case 'rebase':
    case 'cherry-pick':
    case 'revert':
    case 'pull':
    case 'am':
    case 'mv':
      return true
    case 'apply':
      return !has('--check', '--stat', '--numstat', '--summary')
    case 'rm':
      return !has('--cached')
    case 'clean':
      return !(has('--dry-run') || flags.some(flag => /^-[a-z]*n[a-z]*$/.test(flag)))
    case 'stash': {
      const verb = rest.find(one => !one.startsWith('-'))
      return verb === undefined || ['push', 'save', 'pop', 'apply'].includes(verb)
    }
    default:
      return false
  }
}

function segmentMutates(segment: Segment, cwd: string | undefined, depth = 0): boolean {
  const { program, args, text } = segment
  if (program === 'test' || program === '[' || program === '[[') return false
  for (const match of text.matchAll(REDIRECT)) {
    const target = match[2] ?? ''
    if (match[1] === '&' || target === '' || isOffTree(target)) continue
    return true
  }
  const paths = args.filter(arg => !arg.startsWith('-') && !/^[<>&\d]/.test(arg))
  switch (program) {
    case 'xargs': {
      const start = args.findIndex(arg => !arg.startsWith('-'))
      return depth < UNWRAP_DEPTH && start >= 0 && segmentMutates(segmentOf(args.slice(start).join(' ')), cwd, depth + 1)
    }
    case 'git':
      return gitMutates(args, cwd)
    case 'patch':
      return true
    case 'tee':
    case 'rm':
    case 'rmdir':
    case 'unlink':
    case 'touch':
    case 'truncate':
      return paths.some(path => !isOffTree(path))
    case 'cp':
    case 'mv':
    case 'install':
    case 'ln':
    case 'rsync': {
      const target = paths[paths.length - 1]
      return target !== undefined && paths.length > 1 && !isOffTree(target)
    }
    case 'dd':
      return args.some(arg => arg.startsWith('of=') && !isOffTree(arg.slice(3)))
    case 'sed':
    case 'perl':
      return args.some(arg => arg.length < 64 && IN_PLACE.test(arg))
    default:
      break
  }
  if (NON_RUNNERS.has(program)) return false
  return (
    /--(?:fix|write)(?![\w-])/.test(text) ||
    /\bgofmt\s+-w\b/.test(text) ||
    (/\bcargo\s+fmt\b/.test(text) && !/--check/.test(text)) ||
    (/\bruff\s+format\b/.test(text) && !/--(?:check|diff)/.test(text))
  )
}

export function isMutatingCommand(command: string, isReadOnly = false, cwd?: string): boolean {
  if (isReadOnly) return false
  return segmentsOf(command).some(segment => segmentMutates(segment, cwd))
}

type EntryInput =
  | { type: 'edit'; path: string; agentId?: string }
  | { type: 'run'; checks: ClaimCheck[]; command: string; isOk: boolean; isInterrupted: boolean; agentId?: string }

export function appendEntry(log: readonly ClaimEntry[], entry: EntryInput): ClaimEntry[] {
  const seq = (log[log.length - 1]?.seq ?? 0) + 1
  return [...log, { ...entry, seq } as ClaimEntry].slice(-LOG_LIMIT)
}

const EVIDENCE: Record<ClaimKind, { checks: ClaimCheck[]; noun: string }> = {
  test: { checks: ['test'], noun: 'test' },
  lint: { checks: ['lint'], noun: 'lint or typecheck' },
  build: { checks: ['build'], noun: 'build' },
  ci: { checks: ['ci'], noun: 'CI check' },
  verified: { checks: ['test', 'lint', 'build', 'ci'], noun: 'check' },
}

const lastSeq = (log: readonly ClaimEntry[], isMarker: (entry: ClaimEntry) => boolean) =>
  [...log].reverse().find(isMarker)?.seq

const isPush = (entry: ClaimEntry) => entry.type === 'run' && entry.checks.includes('push') && entry.isOk

const shorten = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 3)}...` : text)

export function unverifiedClaims(claims: readonly Claim[], log: readonly ClaimEntry[]): ClaimWarning[] {
  return claims.flatMap(claim => {
    const { checks, noun } = EVIDENCE[claim.kind]
    const isCi = claim.kind === 'ci'
    const since = isCi ? lastSeq(log, isPush) : lastSeq(log, entry => entry.type === 'edit')
    if (since === undefined && (!isCi || !log.some(entry => entry.type === 'edit'))) return []
    const runs = log.filter(
      (entry): entry is Extract<ClaimEntry, { type: 'run' }> =>
        entry.type === 'run' &&
        entry.seq > (since ?? 0) &&
        entry.checks.some(check => checks.includes(check)) &&
        (entry.agentId === undefined || entry.isOk),
    )
    const last = runs[runs.length - 1]
    if (last === undefined) {
      const when = since === undefined ? 'this session' : isCi ? 'after the last push' : 'after the last edit'
      return [{ kind: claim.kind, quote: claim.quote, reason: `no ${noun} ran ${when}` }]
    }
    if (last.isInterrupted) {
      return [{ kind: claim.kind, quote: claim.quote, reason: `the last ${noun} run was interrupted (${shorten(last.command, 40)})` }]
    }
    if (!last.isOk) {
      return [{ kind: claim.kind, quote: claim.quote, reason: `the last ${noun} run failed (${shorten(last.command, 40)})` }]
    }
    return []
  })
}

export const warningLine = (warning: ClaimWarning) => `unverified: "${warning.quote}" · ${warning.reason}`

type RunResult = { interrupted?: unknown }

function debug($: EngineInterface, label: string, error: unknown): void {
  try {
    const message = error instanceof Error ? error.message : String(error)
    $.ui.log(`harness: claims ${label} failed: ${message.slice(0, 160)}`, { to: 'debug' })
  } catch {
    return
  }
}

function isInside(path: string, cwd: string): boolean {
  if (!path.startsWith('/')) return !`/${path}`.includes('/.claude/worktrees/')
  const root = cwd.endsWith('/') ? cwd : `${cwd}/`
  if (path !== cwd && !path.startsWith(root)) return false
  return !path.slice(root.length - 1).includes('/.claude/worktrees/')
}

function isTracked(path: string, cwd: string): boolean {
  return !/\.md$/i.test(path) && isInside(path, cwd)
}

const AIMED_ELSEWHERE = /(?:^|\s)-C(?:\s|$)/

async function mutates($: EngineInterface, command: string, isReadOnly: boolean): Promise<boolean> {
  if (!isMutatingCommand(command, isReadOnly)) return false
  if (!AIMED_ELSEWHERE.test(command)) return true
  return isMutatingCommand(command, isReadOnly, await $.session.root())
}

type RecordInput = { tool: string; agentId?: string } & Record<string, unknown>

async function record(
  $: EngineInterface,
  input: RecordInput,
  ran: { isError?: boolean; isReadOnly?: boolean; result?: unknown },
): Promise<void> {
  const agentId = typeof input.agentId === 'string' ? input.agentId : undefined
  if (EDIT_TOOLS.has(input.tool)) {
    if (ran.isError === true) return
    const cwd = await $.session.root()
    const path = String(input.file_path ?? input.notebook_path ?? '')
    if (!isTracked(path, cwd)) return
    await update($, logAtom, entries => appendEntry(entries ?? [], { type: 'edit', path, ...(agentId === undefined ? {} : { agentId }) }))
    return
  }
  if (input.tool !== 'Bash') return
  const command = String(input.command ?? '')
  const result = typeof ran.result === 'object' && ran.result !== null ? (ran.result as RunResult) : {}
  const isInterrupted = result.interrupted === true
  const isOk = ran.isError !== true && !isInterrupted
  let checks = classifyCommand(command)
  if (!isOk && checks.length > 1) checks = []
  const isMutating = agentId === undefined && (await mutates($, command, ran.isReadOnly === true))
  if (checks.length === 0 && !isMutating) return
  const short = shorten(command, COMMAND_LIMIT)
  await update($, logAtom, entries => {
    let all = entries ?? []
    if (isMutating) all = appendEntry(all, { type: 'edit', path: short })
    if (checks.length > 0) {
      all = appendEntry(all, {
        type: 'run',
        checks,
        command: short,
        isOk,
        isInterrupted,
        ...(agentId === undefined ? {} : { agentId }),
      })
    }
    return all
  })
}

export function registerClaims(on: On): void {
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit', 'Bash'] }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    try {
      await record($, e as unknown as RecordInput, ran)
    } catch (error) {
      debug($, 'record', error)
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', { reason: 'answer' }, async ($, e, next) => {
    const completed = await next(e)
    if (e.agentId !== undefined) return completed
    try {
      const warnings = unverifiedClaims(detectClaims(e.answer), await read($, logAtom))
      await update($, warningsAtom, () => warnings)
      if (warnings.length > 0) $.ui.log(warnings.map(warningLine).join('\n'))
    } catch (error) {
      debug($, 'check', error)
    }
    return completed
  }).catch(($, e, next) => next(e))
}
