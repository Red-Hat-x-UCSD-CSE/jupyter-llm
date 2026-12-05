// Puts generated cells in a target order inside the notebook's shared model.
//
// The model's cell list is refreshed only when a transaction ends, so every
// move runs in its own transaction and positions are read again before each
// one. (Several moves in one transaction read stale positions and lose or
// duplicate cells.)
type Managed = () => Array<{ key: string; index: number }>;

export function placeCells(model: any, managed: Managed, order: string[]): void {
  const slots = managed().map(item => item.index);
  order.forEach((key, position) => {
    const to = slots[position];
    const from = managed().find(item => item.key === key)?.index ?? -1;
    if (from < 0 || to === undefined || from === to) return;
    // Swap within generated slots so hand-written cells keep their places.
    // Earlier slots are already filled, so from > to.
    model.transact(() => model.moveCell(from, to));
    // The cell that was at `to` is now at to + 1; send it to the freed slot.
    if (to + 1 !== from) model.transact(() => model.moveCell(to + 1, from));
  });
}
