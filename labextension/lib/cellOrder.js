export function placeCells(model, managed, order) {
    const slots = managed().map(item => item.index);
    order.forEach((key, position) => {
        var _a, _b;
        const to = slots[position];
        const from = (_b = (_a = managed().find(item => item.key === key)) === null || _a === void 0 ? void 0 : _a.index) !== null && _b !== void 0 ? _b : -1;
        if (from < 0 || to === undefined || from === to)
            return;
        // Swap within generated slots so hand-written cells keep their places.
        // Earlier slots are already filled, so from > to.
        model.transact(() => model.moveCell(from, to));
        // The cell that was at `to` is now at to + 1; send it to the freed slot.
        if (to + 1 !== from)
            model.transact(() => model.moveCell(to + 1, from));
    });
}
// Jupyter copies a cell's metadata when it is pasted, duplicated or split, so a
// copy of a step cell looks like a second cell of that step. Keep the step tag
// on the first cell with it; later copies become the user's own cells.
// Returns how many cells were untagged.
export function untagDuplicateSteps(model) {
    const seen = new Set();
    const copies = [];
    model.cells.forEach((cell) => {
        var _a;
        const aif = (_a = cell.getMetadata) === null || _a === void 0 ? void 0 : _a.call(cell, 'aif');
        if (cell.cell_type !== 'code' || !aif || typeof aif !== 'object' || !aif.id || aif.branch)
            return;
        const id = String(aif.id);
        if (seen.has(id))
            copies.push(cell);
        else
            seen.add(id);
    });
    if (copies.length)
        model.transact(() => copies.forEach(cell => cell.deleteMetadata('aif')));
    return copies.length;
}
// Where the user's own cells sat between steps, kept in each cell's metadata.
// Switching to a workflow that lacks some steps removes the step cells around
// an own cell, so without this a cleanup cell written between steps 1 and 2
// would end up below a later-built step 2. The record names the step that was
// right below the cell.
const PLACE_KEY = 'aif_place';
export function rememberPlaces(model, managed) {
    const steps = managed();
    const stepAt = new Map(steps.map(item => [item.index, item.key]));
    const present = new Set(steps.map(item => item.key));
    const changes = [];
    model.cells.forEach((cell, index) => {
        var _a;
        if (stepAt.has(index))
            return;
        const below = steps.find(item => item.index > index);
        const old = (_a = cell.getMetadata) === null || _a === void 0 ? void 0 : _a.call(cell, PLACE_KEY);
        if (below) {
            if ((old === null || old === void 0 ? void 0 : old.before) !== below.key)
                changes.push(() => cell.setMetadata(PLACE_KEY, { before: below.key }));
        }
        else if (old && present.has(String(old.before))) {
            // The step it was before is now above it: the user moved it to the end.
            changes.push(() => cell.deleteMetadata(PLACE_KEY));
        }
    });
    if (changes.length)
        model.transact(() => changes.forEach(change => change()));
}
// Where to insert step `key` when no later step of `order` is in the notebook:
// after the last step cell, but below the own cells right after it that were
// written above this step (or above a step after it).
export function endInsertIndex(model, managed, order, key) {
    var _a, _b, _c;
    const steps = managed();
    if (!steps.length)
        return model.cells.length;
    const stepIndexes = new Set(steps.map(item => item.index));
    const position = order.indexOf(key);
    let index = steps[steps.length - 1].index + 1;
    while (index < model.cells.length && !stepIndexes.has(index)) {
        const before = (_c = (_b = (_a = model.cells[index]).getMetadata) === null || _b === void 0 ? void 0 : _b.call(_a, PLACE_KEY)) === null || _c === void 0 ? void 0 : _c.before;
        const at = before === undefined ? -1 : order.indexOf(String(before));
        if (position < 0 || at < position)
            break;
        index += 1;
    }
    return index;
}
//# sourceMappingURL=cellOrder.js.map