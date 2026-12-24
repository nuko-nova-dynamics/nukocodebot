const DISTINCT =
  /giving|donor|donat|tithe|pledge|refund|payout|payment|payroll|paypal|autopay|billing|stripe|invoice|checkout|subscription|entitlement|revenuecat|storekit|braintree|adyen|venmo|zelle|merchant|money/giu;
const WHOLE_WORDS =
  /\b(?:gifts?|offerings?|bill(?:s|ed)?|purchases?|charge(?:s|d)?|pay|bank|wallets?|paddle|plaid)\b/giu;

const words = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/([A-Za-z])(\d)/gu, "$1 $2")
    .replace(/(\d)([A-Za-z])/gu, "$1 $2")
    .replace(/[^A-Za-z0-9]+/gu, " ");

export const moneyNamesIn = (text: string): number =>
  (text.match(DISTINCT)?.length ?? 0) + (words(text).match(WHOLE_WORDS)?.length ?? 0);
