// Code the extension runs in the user's kernel, wrapped in a throwaway
// function: its imports and helper names (cell, result, json…) stay local and
// never replace the user's variables. globals() inside is still the notebook's
// namespace, so helpers can read the user's values. Send it with
// store_history: false so execution counts are not used up either.
export function scopedKernelCode(lines) {
    const body = lines.flatMap(line => line.split('\n')).map(line => `    ${line}`).join('\n');
    return `def __aif_run():\n${body}\ntry:\n    __aif_run()\nfinally:\n    del __aif_run`;
}
//# sourceMappingURL=kernelCode.js.map