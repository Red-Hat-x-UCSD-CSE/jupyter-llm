// Warns when the user's own cell reads a value made by a workflow step that
// needs a run: the cell ran fine, but what it shows may be outdated.
// Name matching is by text, not a full parse: it skips strings (except the
// {…} parts of f-strings), comments and attributes, which covers notebook code.

const STRING = /([rRbBuUfF]{0,2})("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;
const NAME = /(?<![.\w])[A-Za-z_]\w*/g;
// `a = …`, `a, b = …`, `a += …` at the start of a line (not `a == …`).
const ASSIGNMENT = /^[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)[ \t]*(?:[-+*/%&|^@]|\/\/|\*\*)?=(?!=)/gm;

function withoutStringsAndComments(code: string): string {
  return code
    .replace(STRING, (_match, prefix: string, body: string) =>
      /f/i.test(prefix) ? ` ${(body.match(/\{[^{}]*\}/g) || []).join(' ')} ` : ' ')
    .replace(/#.*$/gm, '');
}

export function namesRead(code: string): Set<string> {
  return new Set(withoutStringsAndComments(code).match(NAME) || []);
}

export function namesMade(code: string, declared: readonly string[]): Set<string> {
  const made = new Set(declared);
  for (const match of withoutStringsAndComments(code).matchAll(ASSIGNMENT)) {
    match[1].split(',').forEach(name => made.add(name.trim()));
  }
  return made;
}

export type StepForWarning = { number: string; title: string; code: string; outputs: readonly string[]; stale: boolean };

// One sentence naming each outdated value the cell reads and the step it comes
// from, or null. A name made by several steps comes from the last one.
export function staleReadWarning(userCode: string, steps: readonly StepForWarning[]): string | null {
  const maker = new Map<string, StepForWarning>();
  steps.forEach(step => namesMade(step.code, step.outputs).forEach(name => maker.set(name, step)));
  const byStep = new Map<StepForWarning, string[]>();
  namesRead(userCode).forEach(name => {
    const step = maker.get(name);
    if (step?.stale) byStep.set(step, [...(byStep.get(step) || []), name]);
  });
  if (!byStep.size) return null;
  const parts = steps.filter(step => byStep.has(step)).map(step => {
    const names = byStep.get(step) as string[];
    return `${names.join(', ')} ${names.length === 1 ? 'comes' : 'come'} from ${step.number} ${step.title}`;
  });
  return `${parts.join(' and ')}, which ${parts.length === 1 ? 'needs' : 'need'} a run, so this output may be outdated.`;
}
