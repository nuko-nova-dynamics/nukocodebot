export interface AskPlace {
  readonly conversations: boolean;
  readonly deskShows: boolean;
}

export const feedGivesWay = (
  place: AskPlace,
  ask: { readonly waits: boolean; readonly told?: boolean },
): boolean => place.conversations && (ask.told === true || (ask.waits && place.deskShows));
