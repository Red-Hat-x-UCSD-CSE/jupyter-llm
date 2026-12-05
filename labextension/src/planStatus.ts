// Works out whether each planned step's cell has a result that matches its code
// and the steps it depends on. Run records last only for this kernel session,
// so a page reload or kernel restart correctly asks for another run.

export type StepStatus = 'missing' | 'stale' | 'current';
export type TrackedCell = { id: string; stepId: string; source: string };
export type CellRun = { source: string; order: number; ok: boolean };
type StatusStep = { id: string; depends_on: string[] };

export function computeStepStatuses(
  steps: readonly StatusStep[],
  cells: readonly TrackedCell[],
  runs: ReadonlyMap<string, CellRun>
): Record<string, StepStatus> {
  const byStep = new Map<string, TrackedCell>();
  cells.forEach(cell => {
    if (!byStep.has(cell.stepId)) byStep.set(cell.stepId, cell);
  });
  const stepById = new Map(steps.map(step => [step.id, step]));
  const statuses: Record<string, StepStatus> = {};
  const visiting = new Set<string>();

  const statusOf = (step: StatusStep): StepStatus => {
    if (statuses[step.id]) return statuses[step.id];
    const cell = byStep.get(step.id);
    if (!cell) return (statuses[step.id] = 'missing');
    const run = runs.get(cell.id);
    if (!run || !run.ok || run.source !== cell.source || visiting.has(step.id)) return (statuses[step.id] = 'stale');
    visiting.add(step.id);
    const inputsChanged = step.depends_on.some(id => {
      const dependency = stepById.get(id);
      if (!dependency) return false;
      const state = statusOf(dependency);
      // An input step with no cell yet: this step's values came from somewhere
      // else (often another workflow), so they cannot be up to date.
      if (state === 'missing') return true;
      const dependencyRun = runs.get(byStep.get(id)?.id || '');
      return state === 'stale' || !dependencyRun || dependencyRun.order > run.order;
    });
    visiting.delete(step.id);
    return (statuses[step.id] = inputsChanged ? 'stale' : 'current');
  };

  steps.forEach(statusOf);
  return statuses;
}
