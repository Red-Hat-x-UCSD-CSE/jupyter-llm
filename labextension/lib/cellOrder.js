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
//# sourceMappingURL=cellOrder.js.map