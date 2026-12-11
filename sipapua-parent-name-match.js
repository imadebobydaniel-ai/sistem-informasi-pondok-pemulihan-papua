(function () {
'use strict';

function normalizeName(value) {
    return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
        .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

function distance(a, b) {
    let beforePrevious;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(previous[j] + 1, next[j - 1] + 1,
                previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                next[j] = Math.min(next[j], beforePrevious[j - 2] + 1);
            }
        }
        beforePrevious = previous;
        previous = next;
    }
    return previous[b.length];
}

function matchRank(query, name) {
    const candidate = normalizeName(name);
    if (!query || !candidate) return Infinity;
    if (candidate === query) return 0;
    if (candidate.startsWith(query)) return 1;
    if (candidate.includes(query)) return 2;
    const length = query.replaceAll(' ', '').length;
    if (length < 4) return Infinity;
    const budget = length >= 9 ? 2 : 1;
    const words = query.split(' ');
    const tokens = candidate.split(' ');
    let best = Infinity;
    for (let start = 0; start + words.length <= tokens.length; start++) {
        let edits = 0;
        for (const [index, word] of words.entries()) {
            const token = tokens[start + index];
            if (token.startsWith(word)) continue;
            if (word.length < 4) { edits = Infinity; break; }
            const low = Math.max(1, word.length - budget);
            const high = Math.min(token.length, word.length + budget);
            let closest = Infinity;
            for (let size = low; size <= high; size++) {
                closest = Math.min(closest, distance(word, token.slice(0, size)));
            }
            edits += closest;
            if (edits > budget) break;
        }
        if (edits <= budget) best = Math.min(best, 3 + edits);
    }
    return best;
}

const api = { normalizeName, matchRank };
if (typeof module === 'object' && module.exports) module.exports = api;
else globalThis.SIPAPUA_PARENT_NAME_MATCH = api;

})();
