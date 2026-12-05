// Warns when the user's own cell reads a value made by a workflow step that
// needs a run: the cell ran fine, but what it shows may be outdated.
// Name matching is by text, not a full parse: it skips strings (except the
// {…} parts of f-strings), comments and attributes, which covers notebook code.

const STRING = /([rRbBuUfF]{0,2})("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;
const NAME = /(?<![.\w])[A-Za-z_]\w*/g;
const KEYWORDS = new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass',
  'raise', 'return', 'try', 'while', 'with', 'yield']);
const TARGET = String.raw`[\[(]?\s*[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*,?\s*[\])]?`;
// `a = …`, `a, b = …`, `(a, b) = …`, `a: int = …`, `a += …` (not `a == …`).
const ASSIGNMENT = new RegExp(String.raw`^(${TARGET})\s*(?::[^=]+)?(?:[-+*/%&|^@]|//|\*\*|<<|>>)?=(?!=)`);
const AUGMENTED = /^\s*[A-Za-z_]\w*\s*(?:[-+*/%&|^@]|\/\/|\*\*|<<|>>)=/;

// The {…} parts of an f-string body, nested braces included ({value:{width}}).
function fStringFields(body: string): string {
  let depth = 0;
  let out = '';
  for (const char of body) {
    if (char === '{') depth += 1;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if (depth > 0) out += char;
    if (depth > 0 && char === '{') out += ' ';
  }
  return out;
}

function withoutStringsAndComments(code: string): string {
  return code
    .replace(STRING, (_match, prefix: string, body: string) => (/f/i.test(prefix) ? ` ${fStringFields(body)} ` : ' '))
    .replace(/#.*$/gm, '');
}

function names(text: string): string[] {
  return (text.match(NAME) || []).filter(name => !KEYWORDS.has(name));
}

// Lines that run at the top level of the cell: lines inside a def or class
// body are skipped (their names are local), but loop and if bodies are kept.
function topLevelLines(code: string): string[] {
  const kept: string[] = [];
  let bodyIndent: number | null = null;
  withoutStringsAndComments(code).split('\n').forEach(line => {
    if (!line.trim()) return;
    const indent = line.length - line.trimStart().length;
    if (bodyIndent !== null && indent > bodyIndent) return;
    bodyIndent = null;
    kept.push(line);
    if (/^\s*(?:async\s+)?(?:def|class)\s/.test(line)) bodyIndent = indent;
  });
  return kept;
}

// Names one top-level line makes, and the part of the line that is read.
function splitLine(line: string): { made: string[]; read: string } {
  const text = line.trim();
  let match = text.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)(.*)$/);
  if (match) return { made: [match[1]], read: text.startsWith('class') ? match[2] : '' };
  match = text.match(/^import\s+(.+)$/);
  if (match) return { made: match[1].split(',').map(part => part.trim().split(/\s+as\s+/).pop()!.split('.')[0]), read: '' };
  match = text.match(/^from\s+\S+\s+import\s+\(?(.+?)\)?$/);
  if (match) return { made: match[1].split(',').map(part => part.trim().split(/\s+as\s+/).pop()!).filter(Boolean), read: '' };
  match = text.match(/^(?:async\s+)?for\s+(.+?)\s+in\s+(.+):$/);
  if (match) return { made: names(match[1]), read: match[2] };
  match = text.match(/^(?:async\s+)?with\s+(.+):$/);
  if (match) {
    const made = [...match[1].matchAll(/\bas\s+([A-Za-z_]\w*)/g)].map(item => item[1]);
    return { made, read: match[1].replace(/\bas\s+[A-Za-z_]\w*/g, ' ') };
  }
  match = text.match(/^del\s+(.+)$/);
  if (match) return { made: [], read: '' };
  match = text.match(ASSIGNMENT);
  if (match) {
    const rest = text.slice(match[0].length);
    // `a += 1` reads `a` too.
    return { made: names(match[1]), read: AUGMENTED.test(text) ? `${match[1]} ${rest}` : rest };
  }
  return { made: [], read: text };
}

// Keyword-argument names (`f(average=3)`) are not reads.
function withoutKeywordNames(text: string): string {
  return text.replace(/([(,]\s*)[A-Za-z_]\w*\s*=(?!=)/g, '$1');
}

export function namesRead(code: string): Set<string> {
  return new Set(names(withoutStringsAndComments(code)));
}

export function namesMade(code: string, declared: readonly string[]): Set<string> {
  const made = new Set(declared);
  topLevelLines(code).forEach(line => splitLine(line).made.forEach(name => made.add(name)));
  return made;
}

// Names a cell reads that it did not set itself first: values from elsewhere.
export function externalReads(code: string): Set<string> {
  const external = new Set<string>();
  const local = new Set<string>();
  topLevelLines(code).forEach(line => {
    const { made, read } = splitLine(line);
    names(withoutKeywordNames(read)).forEach(name => {
      if (!local.has(name)) external.add(name);
    });
    made.forEach(name => local.add(name));
  });
  return external;
}

export type StepForWarning = { number: string; title: string; code: string; outputs: readonly string[]; stale: boolean };

// One sentence naming each outdated value the cell reads and the step it comes
// from, or null. A name made by several steps comes from the last one.
export function staleReadWarning(userCode: string, steps: readonly StepForWarning[]): string | null {
  const maker = new Map<string, StepForWarning>();
  steps.forEach(step => namesMade(step.code, step.outputs).forEach(name => maker.set(name, step)));
  const byStep = new Map<StepForWarning, string[]>();
  externalReads(userCode).forEach(name => {
    const step = maker.get(name);
    if (step?.stale) byStep.set(step, [...(byStep.get(step) || []), name]);
  });
  if (!byStep.size) return null;
  const parts = steps.filter(step => byStep.has(step)).map(step => {
    const found = byStep.get(step) as string[];
    return `${found.join(', ')} ${found.length === 1 ? 'comes' : 'come'} from ${step.number} ${step.title}`;
  });
  return `${parts.join(' and ')}, which ${parts.length === 1 ? 'needs' : 'need'} a run, so this output may be outdated.`;
}
