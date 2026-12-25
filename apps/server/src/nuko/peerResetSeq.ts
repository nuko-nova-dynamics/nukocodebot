const peerResetSeq = new Map<string, number>();

export const noteNukoPeerReset = (environmentId: string): void => {
  peerResetSeq.set(environmentId, (peerResetSeq.get(environmentId) ?? 0) + 1);
};

export const getNukoPeerResetSeq = (environmentId: string): number =>
  peerResetSeq.get(environmentId) ?? 0;
