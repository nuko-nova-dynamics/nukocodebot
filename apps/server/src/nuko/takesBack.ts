import {
  ownerMessageWithholdsMerge,
  ownerSaid,
  speaksOfMerging,
  splitCardAnswer,
} from "./constitution/lineage.ts";

const TAKES_BACK = [
  /\b(?:don't|dont|do not|never|should not|shouldn't|must not|no longer)\b(?!\s+(?:know|think|care|mind|worry|forget|see|understand|believe)\b)/iu,
  /(?:^|[.!?,;:\n]|\b(?:please|actually|but|so|then|just|ok|okay))\s*(?:no|nope|nah|not\s+(?:now|yet)|stop|wait|hold(?:\s+(?:on|off))?|cancel|never\s*mind|forget\s+(?:it|that|this)|undo|leave\s+(?:it|that)|skip)\b(?!\s+(?:problem|worries)\b)/iu,
];

export const nukoTakesBack = ({ text }: { readonly text: string }) => {
  const said = ownerSaid(text.trim());
  return ownerMessageWithholdsMerge(text) || TAKES_BACK.some((words) => words.test(said));
};

const BOT_WORDS = /\[[^\]]*\]\(t3-(?:citation|context):[^)\s]*\)|^\s*>.*$/gmu;
const LINKS = /https?:\S+/gu;
const PICK = /^[A-F](?:\s*,\s*[A-F])*(?:\r?\n|$)/u;
const DESCRIBES = new RegExp(
  [
    String.raw`\b(?:I|we|they|he|she|it|who|which|that|people|bots?)\s+(?:(?:really|just|still|even|also|usually|probably)\s+)*(?:don't|dont|do\s+not|never)\s+(?:(?:really|even|ever|just)\s+)*(?:like|love|see|hear|get|got|have|trust|remember|recall|know|think|care|mind|understand|believe|said|say|asked|ask|find|answer|miss|work|mean|matter|exist|help|fit|seem|sound|look|follow|need(?!\s+(?:this|that|these|those|it|the)\b))\b`,
    String.raw`\bnever\s+(?:\p{L}+ed|got|said|went|came|told|saw|had|was|were)\b(?!\s+(?:without|until|before))`,
    String.raw`\b(?:can't|cannot|can\s+not|won't|doesn't)\s+(?:wait|stop)\b`,
  ].join("|"),
  "giu",
);
const SAYS_NO = /\b(?:\p{L}+n't|dont|not|never|cannot|no)\b/iu;
const ROLLS_OUT = /\broll/iu;
const REFERS_TO = /\]\(|https?:|^\s*>/imu;
const SENTENCES = /[.!?\n;]+/u;
const ASKS_TO_WAIT = [
  ...TAKES_BACK,
  /\b(?:hold\s+(?:on|off|it|this|that)|on\s+hold|pause|not\s+(?:yet|now|today|before|until)|wait|cancel|stop)\b/iu,
  /\b(?:let|lemme|show|send)\b(?:\s+me)?\s+(?:\p{L}+\s+){0,4}first\b|\b(?:let\s+me|lemme)\s+(?:see|look|check|review|read|approve|test|try)\b(?!\s+if\b)/iu,
  /\b(?:after|until|till|before)\s+I(?:'ve|\s+have)?\s+(?:\p{L}+\s+)?(?:see|saw|seen|look|looked|check|checked|review|reviewed|approve|approved|say|said|ok|test|tested|read)\b/iu,
  /(?:^|[.!?¡¿,;:\n]|\b(?:no|ok|oye|mejor|pero))\s*(?:para(?=\s*(?:$|[.!,;:\n]|(?:ya|ah[ií]|un\s+momento)(?!\p{L})))|(?:p[aá]ra(?:lo|la|los|las|le)|pare|alto|detente|det[eé]n(?:lo|la)?|cancela(?:lo|la)?)(?!\p{L}))/iu,
  /(?<!\p{L})(?:esp[eé]r(?:a|ate|ame|alo|ala|e|en|emos)|aguanta(?:te)?|(?:todav[ií]a|a[uú]n)\s+no|no\s+hasta|hasta\s+que)(?!\p{L})/iu,
  /(?<!\p{L})no(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})(?:todav[ií]a|a[uú]n)(?!\p{L})/iu,
  /(?<!\p{L})no\s+(?:(?:me|se|lo|la|los|las)\s+){0,2}(?:publi|lanc|sub[aie]|merge|mezcl|despl[ie]|instal|mand|env[ií]|hag|cambi|toqu|pong|saqu|actualic|apliqu|integr|fusion)/iu,
  /(?<!\p{L})(?:d[eé]ja(?:me|melo|mela)|d[eé]jenme|quiero)\s+(?:ver|revisar|mirar)(?:l[oa]s?)?(?!\p{L})/iu,
];

const ownWordsOf = (text: string) => {
  const { choices, replyText } = splitCardAnswer(text.trim());
  const own =
    choices.length > 0
      ? [...choices.map(({ label }) => label), replyText.replace(PICK, "")].join("\n")
      : text;
  return own.replace(BOT_WORDS, " ").replace(/[‘’ʼ]/gu, "'").replace(LINKS, " ").trim();
};

export const nukoAsksToWait = (text: string): boolean => {
  const own = ownWordsOf(text);
  const asked = own.replace(DESCRIBES, " ").trim();
  return (
    ASKS_TO_WAIT.some((words) => words.test(asked)) ||
    own
      .split(SENTENCES)
      .some((said) => SAYS_NO.test(said) && (speaksOfMerging(said) || ROLLS_OUT.test(said)))
  );
};

const MERGES = "(?:merge|ship|release|publish|deploy|install)";
const MERGES_AND = String.raw`${MERGES}(?:(?:[\s,]+and)?[\s,]+${MERGES})*`;
const LEADS_IN = String.raw`(?:(?:dude|please|yes|yeah|yep|ok|okay|just|now|then|so|and|go|ahead|you|can|let's|lets)[\s,]+)*`;
const TIME = /(?:[\s,]+(?:tonight|today|now|please|already))+$/iu;
const THINGS = "fix(?:es)?|prs?|pull|requests?|changes?|updates?";
const LIFT = new RegExp(String.raw`^${LEADS_IN}${MERGES_AND}\s+(.+)$`, "iu");
const LIFTS_ALL = new RegExp(
  String.raw`^(?:all|everything)(?:\s+the)?(?:\s+(?:fixes|prs|pull\s+requests|changes|updates))?(?:[\s,]+and[\s,]+${MERGES_AND}(?:\s+(?:them|it))?)?$`,
  "iu",
);
const NO_SUBJECT = new RegExp(
  `^(?:a|an|and|the|all|everything|of|for|on|in|with|to|${THINGS})$`,
  "iu",
);
const WAIT_WORD = /^(?:hold|off|wait|stop|cancel|not|yet|do|don't|dont)$/iu;
const VERB = new RegExp(`^${MERGES}$`, "iu");
const EVERYTHING = /\b(?:all|everything)\b/iu;
const ONLY_NUMBERS = /^#\d+(?: #\d+)*$/u;

const wordsOf = (text: string) =>
  [
    ...new Set(
      (text.toLowerCase().match(/#\d+|[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? []).filter(
        (word) => !NO_SUBJECT.test(word),
      ),
    ),
  ].toSorted();

export const nukoLiftsWaitsAbout = (text: string): ((wait: string) => boolean) | undefined => {
  const own = ownWordsOf(text).replace(/[\s,]*\bstop\s+ask\p{L}*(?:\s+me)?/giu, "");
  if (REFERS_TO.test(text) || ownerMessageWithholdsMerge(own) || nukoAsksToWait(own))
    return undefined;
  const sentences = own.split(SENTENCES).filter((sentence) => sentence.trim() !== "");
  const lifted = sentences.flatMap((sentence) => {
    const what = LIFT.exec(sentence.trim())?.[1]?.replace(TIME, "");
    if (what === undefined) return [];
    if (LIFTS_ALL.test(what)) return [""];
    const subject = wordsOf(what).join(" ");
    return (EVERYTHING.test(what) && subject !== "") || ONLY_NUMBERS.test(subject) ? [subject] : [];
  });
  if (own.includes("?") || lifted.length === 0 || lifted.length < sentences.length)
    return undefined;
  return (wait) => {
    const about = wordsOf(ownWordsOf(wait)).filter(
      (word) => !WAIT_WORD.test(word) && !VERB.test(word),
    );
    return lifted.includes("") || (about.length > 0 && lifted.includes(about.join(" ")));
  };
};
