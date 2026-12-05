// Links each generated cell to its plan step: a header naming the step, and
// hover highlighting in both directions with the plan panel. Also marks where
// the user's own cells after the last step begin (the shared ending).
import { stepNumber } from './planPanel';
function stepIdOf(widget) {
    var _a, _b, _c;
    if (((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) !== 'code')
        return null;
    const aif = (_c = (_b = widget.model).getMetadata) === null || _c === void 0 ? void 0 : _c.call(_b, 'aif');
    return (aif === null || aif === void 0 ? void 0 : aif.id) && !aif.branch ? String(aif.id) : null;
}
// Cells after the last workflow cell that are not workflow cells: the user's
// own ending (e.g. printing the result). Compare runs them after every workflow.
function endingStart(widgets) {
    let last = -1;
    widgets.forEach((widget, index) => {
        if (stepIdOf(widget))
            last = index;
    });
    return last < 0 ? -1 : last + 1;
}
export function sharedEndingCode(panel) {
    const widgets = panel.content.widgets;
    const start = endingStart(widgets);
    if (start < 0)
        return [];
    return widgets.slice(start)
        .filter(widget => { var _a, _b, _c; return ((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) === 'code' && !((_c = (_b = widget.model).getMetadata) === null || _c === void 0 ? void 0 : _c.call(_b, 'aif')); })
        .map(widget => String(widget.model.sharedModel.getSource()))
        .filter(code => code.trim());
}
export function cellsBetweenSteps(panel) {
    const widgets = panel.content.widgets;
    const start = endingStart(widgets);
    const found = [];
    const above = [];
    widgets.forEach((widget, index) => {
        var _a, _b, _c;
        const stepId = stepIdOf(widget);
        if (stepId) {
            above.unshift(stepId);
            return;
        }
        if (!above.length || index >= start || ((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) !== 'code' || ((_c = (_b = widget.model).getMetadata) === null || _c === void 0 ? void 0 : _c.call(_b, 'aif')))
            return;
        const code = String(widget.model.sharedModel.getSource());
        if (code.trim())
            found.push({ position: index + 1, code, stepsAbove: [...above] });
    });
    return found;
}
// The user's own code cells (not steps) at or after a notebook position.
export function ownCellsFrom(panel, from) {
    return panel.content.widgets.slice(from)
        .filter(widget => {
        var _a, _b, _c;
        return ((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) === 'code' && !stepIdOf(widget) && !((_c = (_b = widget.model).getMetadata) === null || _c === void 0 ? void 0 : _c.call(_b, 'aif'))
            && String(widget.model.sharedModel.getSource()).trim();
    });
}
const ENDING_NOTE = 'Your own cells: not part of any workflow. They stay here when you switch workflows, and Compare runs them after each workflow.';
// Only the step's number and name: the Steps panel already says what it uses and makes.
export function headerText(step, index) {
    return `${stepNumber(index)} ${step.title}`;
}
export function linkCellsToSteps(panel, steps, onHover, 
// A note for a cell whose output is left over from another workflow, or null.
outputNote = () => null) {
    var _a;
    let highlighted = null;
    const refresh = () => {
        const plan = steps();
        const ending = endingStart(panel.content.widgets);
        panel.content.widgets.forEach((widget, position) => {
            var _a, _b, _c;
            const node = widget.node;
            (_a = node.querySelector(':scope > .aif-step-header')) === null || _a === void 0 ? void 0 : _a.remove();
            (_b = node.querySelector(':scope > .aif-ending-divider')) === null || _b === void 0 ? void 0 : _b.remove();
            (_c = node.querySelector(':scope > .aif-output-note')) === null || _c === void 0 ? void 0 : _c.remove();
            const note = outputNote(widget);
            if (note) {
                const label = document.createElement('div');
                label.className = 'aif-output-note';
                label.textContent = note;
                node.prepend(label);
            }
            if (position === ending) {
                const divider = document.createElement('div');
                divider.className = 'aif-ending-divider';
                divider.textContent = 'Your own cells · run after every workflow in Compare';
                divider.title = ENDING_NOTE;
                node.prepend(divider);
            }
            const stepId = stepIdOf(widget);
            node.classList.toggle('aif-step-linked', stepId !== null && stepId === highlighted);
            if (!stepId)
                return;
            const index = plan.findIndex(step => step.id === stepId);
            if (index < 0)
                return;
            const header = document.createElement('div');
            header.className = 'aif-step-header';
            header.textContent = headerText(plan[index], index);
            header.title = plan[index].purpose || '';
            node.prepend(header);
            if (!node.dataset.aifLinked) {
                node.dataset.aifLinked = 'true';
                // Read the id on each hover: a checkout can change the cell's step.
                node.addEventListener('mouseenter', () => onHover(stepIdOf(widget)));
                node.addEventListener('mouseleave', () => onHover(null));
            }
        });
    };
    const highlightCell = (stepId) => {
        highlighted = stepId;
        panel.content.widgets.forEach((widget) => {
            const match = stepId !== null && stepIdOf(widget) === stepId;
            widget.node.classList.toggle('aif-step-linked', match);
            if (!match)
                return;
            // The windowed notebook scrolls itself; 'smart' leaves a visible cell alone and centers a far one.
            void panel.content.scrollToCell(widget, 'smart');
        });
    };
    let timer;
    (_a = panel.content.model) === null || _a === void 0 ? void 0 : _a.cells.changed.connect(() => {
        window.clearTimeout(timer);
        timer = window.setTimeout(refresh, 150);
    });
    panel.disposed.connect(() => window.clearTimeout(timer));
    return { highlightCell, refresh };
}
//# sourceMappingURL=cellLink.js.map