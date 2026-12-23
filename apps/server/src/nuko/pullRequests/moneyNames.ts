const MONEY_OR_GIVING =
  /\b(?:giving|gifts?|donors?|donat(?:e|ed|ion|ions)|tithes?|offerings?|pledges?|refund(?:s|ed)?|payouts?|payments?|autopay|billing|bill(?:s|ed)?|stripe|invoices?|checkout|purchases?|subscriptions?|charge(?:s|d)?)\b/giu;

const words = (text: string) =>
  text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[^A-Za-z0-9]+/gu, " ");

export const moneyNamesIn = (text: string): number =>
  words(text).match(MONEY_OR_GIVING)?.length ?? 0;
