// One set of words for "what does this change mean for my cells", shared by the
// planner's revision card and the cell AI's downstream-impact page, so the same
// situation never gets two different names. NEEDS RUN is also the Steps panel status.
export const CHANGE_LABELS = {
    newCode: 'NEW CODE',
    needsRun: 'NEEDS RUN',
    noChange: 'NO CHANGE'
};
// Lines for the planner's revision card. name(id) gives "③ Group by species".
export function effectLines(effects, name) {
    const reasons = effects.reasons || {};
    const rerun = effects.rerun || [];
    const why = (id) => (reasons[id] ? ` (${reasons[id]})` : '');
    const same = effects.keep.filter(id => !rerun.includes(id));
    return [
        ...effects.generate.map(id => ({ kind: 'changed', text: `New code: ${name(id)}${why(id)}` })),
        ...rerun.map(id => ({ kind: 'stale', text: `Needs run: ${name(id)}${why(id)}` })),
        ...effects.remove.map(id => ({ kind: 'removed', text: `Removes cell: ${name(id)}` })),
        ...(same.length ? [{ kind: 'same', text: `No change: ${same.map(name).join(', ')}` }] : [])
    ];
}
// Badge for a cell on the downstream-impact page.
export function impactBadge(state) {
    if (state === 'changed')
        return CHANGE_LABELS.newCode;
    return state === 'affected' ? CHANGE_LABELS.needsRun : CHANGE_LABELS.noChange;
}
// The reason between two cells on the downstream-impact page.
export function impactReason(names, uses) {
    if (!uses)
        return "doesn't use anything that changed";
    return names.length ? `uses ${names.join(', ')}, which changed` : 'may use what changed';
}
export const IMPACT_HELP = `${CHANGE_LABELS.needsRun} cells use a value this revision changes. SUGGEST DOWNSTREAM CELLS checks whether their code must change too.`;
// After a planner change rewrote a step: point at the Steps panel's ⚠ for the later
// steps written for the old code. Empty when no ⚠ appeared, so it never promises one.
export function adaptHint(warned) {
    if (!warned.length)
        return '';
    const join = (items) => {
        const unique = Array.from(new Set(items));
        return unique.length < 2 ? unique.join('') : `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
    };
    const steps = join(warned.map(item => item.step));
    const upstream = join(warned.map(item => item.upstream));
    return warned.length === 1
        ? `${steps} was written for the old ${upstream}. In the Steps panel, its ⚠ ASK AI TO ADAPT IT checks whether its code still fits.`
        : `${steps} were written for the old ${upstream}. In the Steps panel, their ⚠ ASK AI TO ADAPT IT checks whether their code still fits.`;
}
//# sourceMappingURL=changeWords.js.map