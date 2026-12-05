// Which lines differ between two workflows' code columns on the compare page,
// by longest common subsequence of lines (so a moved or repeated line is not
// mistaken for an unchanged one). Returns the differing line numbers of each side.
export function differingLines(left, right) {
    const a = left.split('\n');
    const b = right.split('\n');
    // lengths[i][j] = common lines in a[i:] and b[j:]
    const lengths = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
        for (let j = b.length - 1; j >= 0; j -= 1) {
            lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
    }
    const onlyLeft = new Set(a.map((_line, index) => index));
    const onlyRight = new Set(b.map((_line, index) => index));
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            onlyLeft.delete(i);
            onlyRight.delete(j);
            i += 1;
            j += 1;
        }
        else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
            i += 1;
        }
        else {
            j += 1;
        }
    }
    // Blank lines are never highlighted on their own.
    [[onlyLeft, a], [onlyRight, b]].forEach(([set, lines]) => set.forEach(index => {
        if (!lines[index].trim())
            set.delete(index);
    }));
    return [onlyLeft, onlyRight];
}
//# sourceMappingURL=compareDiff.js.map