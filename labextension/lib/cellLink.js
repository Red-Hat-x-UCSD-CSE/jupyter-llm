// Links each generated cell to its plan step: a header naming the step, and
// hover highlighting in both directions with the plan panel.
import { stepNumber } from './planPanel';
function stepIdOf(widget) {
    var _a, _b, _c;
    if (((_a = widget === null || widget === void 0 ? void 0 : widget.model) === null || _a === void 0 ? void 0 : _a.type) !== 'code')
        return null;
    const aif = (_c = (_b = widget.model).getMetadata) === null || _c === void 0 ? void 0 : _c.call(_b, 'aif');
    return (aif === null || aif === void 0 ? void 0 : aif.id) && !aif.branch ? String(aif.id) : null;
}
export function headerText(step, index) {
    const inputs = (step.inputs || []).join(', ');
    const outputs = (step.outputs || []).join(', ');
    const flow = [inputs && `uses ${inputs}`, outputs && `makes ${outputs}`].filter(Boolean).join(' · ');
    return `${stepNumber(index)} ${step.title}${flow ? ` · ${flow}` : ''}`;
}
export function linkCellsToSteps(panel, steps, onHover) {
    var _a;
    let highlighted = null;
    const refresh = () => {
        const plan = steps();
        panel.content.widgets.forEach((widget) => {
            var _a;
            const node = widget.node;
            (_a = node.querySelector(':scope > .aif-step-header')) === null || _a === void 0 ? void 0 : _a.remove();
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