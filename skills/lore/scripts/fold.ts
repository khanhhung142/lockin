// fold.ts - the one accent folding the pack uses (precedent.ts searches, pack-check.ts's deny list).
// Case and accents dropped, so a word matches however it is written or stored: NFD splits each letter from its marks,
// which are dropped; d with stroke has no decomposition, so it maps to d by hand.
export const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/\u0111/g, "d");
