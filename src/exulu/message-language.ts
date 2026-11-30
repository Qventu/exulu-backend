/**
 * Which language a chat message is written in.
 *
 * Built for one job: deciding whether to tell the model "the user wrote in X,
 * answer in X" (response-language.ts). That makes a wrong answer worse than no
 * answer, so every path here gives up rather than guess.
 *
 * Three sources, by what each is good at:
 *
 * 1. Script. Kana is Japanese and Hangul is Korean whatever the length.
 * 2. Function words ("what", "is", "the" / "was", "ist", "der"), for text in
 *    Latin script. They decide short messages, which is where this matters
 *    most. Two languages are compared on the words only one of them has.
 * 3. franc, a trigram detector that knows far more languages, for longer text
 *    only. Measured on 1,411 real chat questions (German and English): at 60
 *    letters and more, with a clear lead over its second guess, it named the
 *    right language 406 times out of 406; under 30 letters it was right less
 *    than half the time ("What is CANopen?" came back as German).
 *
 * No language is returned for product names, codes and keyword-only messages,
 * for two languages in one message, and for short text in a language without a
 * word list.
 */
import { francAll } from "franc";

/** Function words per language, with a few words questions are made of. Single letters are ignored. */
const FUNCTION_WORDS: Record<string, string> = {
  en: `the and is are were be been am do does did have has had will would can could should may might must
    what which who whom whose when where why how many much this that these those there here it its you your yours
    we our they their them he she his her me my of to in on at for from with without about into by as if or but not
    no yes any some all please thanks thank hello hi an than then so because while also only very just mean means show shows tell`,
  de: `der die das den dem des ein eine einen einem einer eines und oder aber nicht kein keine ist sind war waren
    wird werden wurde wurden hat haben hatte hast kann können konnte muss müssen soll sollen darf wie was wer wo
    wann warum wieso welche welcher welches viele viel ich du er sie es wir ihr mich mir dich dir uns euch mein
    meine dein deine sein seine von zu zum zur bei beim mit ohne für auf aus nach über unter vor im am an in um
    durch wenn weil dass ob auch nur noch schon sehr bitte danke hallo ja nein man sich dieser diese dieses gibt
    als bis gegen zwischen damit dann bedeutet bedeuten heißt zeigt zeige kennst welche gibt wieviel kannst könnt könnte könnten habt`,
  nl: `de het een en of maar niet geen is zijn was waren wordt worden werd heeft hebben had kan kunnen moet moeten
    zal zullen wat wie waar wanneer waarom hoe welke veel ik jij je hij zij ze wij we jullie mij me mijn jouw uw
    van naar bij met zonder voor op uit over onder in om door als omdat dat die deze dit ook nog al zeer erg
    alstublieft bedankt hoi ja nee er aan te betekent heet toont`,
  fr: `le la les un une des du de et ou mais ne pas non oui est sont était être a ont avait avoir peut peuvent
    doit doivent que qui quoi quel quelle quels quelles où quand pourquoi comment combien je tu il elle nous vous
    ils elles me te se mon ma mes ton ta tes son sa ses notre votre leur à au aux avec sans pour sur dans par en
    si parce ce cette ces aussi très bonjour merci plus`,
  es: `el la los las un una unos unas y o pero no sí es son era ser está están estar ha han había haber puede
    pueden debe deben que quién qué cuál cuáles dónde cuándo cómo cuánto cuántos yo tú él ella nosotros ustedes
    ellos ellas me te se mi mis tu tus su sus nuestro de del al a con sin para por en sobre si porque este esta
    estos estas también muy hola gracias más`,
  it: `il lo la i gli le un uno una e o ma non no sì è sono era essere ha hanno aveva avere può possono deve
    devono che chi cosa quale quali dove quando perché come quanto quanti io tu lui lei noi voi loro mi ti si
    mio mia tuo tua suo sua nostro di del della dei delle a al alla da dal dalla con senza per su in tra fra se
    questo questa questi queste anche molto ciao grazie più`,
  pt: `o a os as um uma uns umas e ou mas não sim é são era ser está estão estar tem têm tinha ter pode podem
    deve devem que quem qual quais onde quando porque como quanto quantos eu tu ele ela nós vocês eles elas me
    te se meu minha teu tua seu sua nosso de do da dos das ao à com sem para por em no na nos nas sobre este
    esta estes estas também muito olá obrigado obrigada mais`,
  sv: `och att det är ett som på av för med till har inte om jag du han hon vi ni kan ska skulle     vad hur när varför vilken vilka eller men från efter utan över under också mycket här där mig dig sig min din
    tack hej ja nej finns blir vara detta dessa`,
  da: `og det et som på af med til har ikke om jeg du han hun vi kan skal skulle hvad
    hvordan hvornår hvorfor hvilken hvilke eller men fra efter uden over under også meget her mig dig sig
    min din tak hej ja nej findes bliver være dette disse`,
  nb: `og det et som på av med til har ikke om jeg du han hun vi dere kan skal skulle     hva hvordan når hvorfor hvilken hvilke eller men fra etter uten over under også mye her meg deg seg min
    din takk hei ja nei finnes blir være dette disse`,
  pl: `i w na z do się nie to jest że jak co czy ale lub oraz dla od po przez przy za o są był była było być ma
    mają może mogę można ten ta te tego tej tym który która które gdzie kiedy dlaczego ile ja ty on ona my wy
    oni mi mnie ci go jej ich tak też już tylko bardzo proszę dziękuję cześć jaki jaka jakie`,
  cs: `a v na s z do se ne to je že jak co ale nebo pro od po při za o jsou byl byla bylo být má mají může mohu
    lze ten ta to tento tato který která které kde kdy proč kolik já ty on ona my vy oni mi mě ti ho jí jich
    ano také už jen velmi prosím děkuji ahoj jaký jaká jaké`,
  tr: `ve bir bu şu için ile mi mı mu mü ne nasıl neden nerede hangi kaç değil var yok ben sen biz siz
    onlar bana sana ona bize size gibi kadar ama veya çok daha evet hayır lütfen teşekkürler merhaba olarak
    olan ise ki her şey`,
  fi: `ja on ei että se tämä tuo mikä mitä miten miksi missä milloin kuka tai mutta jos kun niin myös vain hyvin
    minä sinä hän me te he minun sinun ovat oli olla voi voiko pitää kanssa ilman kyllä kiitos hei ole`,
  ro: `și în la de cu pe din pentru nu este sunt era fi are au poate pot trebuie ce cum când unde care cât eu tu
    el ea noi voi ei ele mă te se meu mea sau dar dacă acest această aceste foarte mai da mulțumesc bună un o
    al ale lui`,
  hu: `és a az egy nem van volt lesz hogy mi mit miért hol mikor hogyan melyik ki én te ő mi ti ők vagy de ha is
    csak nagyon igen köszönöm szia kell lehet tud meg el be ki fel le ez ezt azt ezek`,
};

const LISTS: [string, Set<string>][] = Object.entries(FUNCTION_WORDS).map(([language, list]) => [
  language,
  new Set(list.split(/\s+/).filter((word) => word.length > 1)),
]);

/**
 * Languages whose function words overlap so much that hits in both say
 * "one of these", not "two languages in one message".
 */
const FAMILY: Record<string, string> = { sv: "nordic", da: "nordic", nb: "nordic", cs: "west-slavic", pl: "west-slavic" };
const family = (language: string): string => FAMILY[language] ?? language;

/** The winner needs this many times the words of each other language. */
const MARGIN = 2;
/** Two or more hits must also be at least this share of the words. */
const MIN_SHARE = 0.2;
/** Under this many letters franc is not asked. */
const FRANC_MIN_LETTERS = 60;
/** franc scores its guesses 1 (best) downwards; the second must be this far behind. */
const FRANC_MIN_LEAD = 0.1;

/** franc's ISO 639-3 codes for the languages it may answer with, by script. */
const FRANC_LATIN: Record<string, string> = {
  eng: "en", deu: "de", nld: "nl", fra: "fr", spa: "es", ita: "it", por: "pt", swe: "sv", dan: "da", nob: "nb",
  fin: "fi", pol: "pl", ces: "cs", slk: "sk", hun: "hu", ron: "ro", tur: "tr", hrv: "hr", slv: "sl", lit: "lt",
  lav: "lv", est: "et", ind: "id", vie: "vi", cat: "ca",
};
const FRANC_CYRILLIC: Record<string, string> = { rus: "ru", ukr: "uk", bul: "bg", srp: "sr", bel: "be", mkd: "mk" };
const FRANC_ARABIC: Record<string, string> = { arb: "ar", pes: "fa", urd: "ur" };

/** Scripts that name their language on their own. Kana is tested before Han: Japanese uses both. */
const SCRIPT_LANGUAGE: [RegExp, string][] = [
  [/[\p{Script=Hiragana}\p{Script=Katakana}]/gu, "ja"],
  [/\p{Script=Hangul}/gu, "ko"],
  [/\p{Script=Han}/gu, "zh"],
  [/\p{Script=Thai}/gu, "th"],
  [/\p{Script=Hebrew}/gu, "he"],
  [/\p{Script=Greek}/gu, "el"],
  [/\p{Script=Devanagari}/gu, "hi"],
];

export type MessageLanguage = {
  /** A locale such as "en", or null when it cannot be told. */
  language: string | null;
  /** True when the message holds two languages; false also when nothing was found. */
  mixed: boolean;
};

const NONE: MessageLanguage = { language: null, mixed: false };
const MIXED: MessageLanguage = { language: null, mixed: true };

const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

function franc(prose: string, only: Record<string, string>, minLetters: number): string | null {
  if (count(prose, /\p{L}/gu) < minLetters) return null;
  const guesses = francAll(prose, { only: Object.keys(only), minLength: 3 });
  const best = guesses[0];
  if (!best || best[0] === "und") return null;
  if (best[1] - (guesses[1]?.[1] ?? 0) < FRANC_MIN_LEAD) return null;
  return only[best[0]] ?? null;
}

function readText(text: string): MessageLanguage {
  const prose = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b(https?:\/\/|www\.)\S+/gi, " ")
    .toLowerCase();
  const letters = count(prose, /\p{L}/gu);
  if (letters === 0) return NONE;

  // Other scripts first. A product name in Latin letters inside a Japanese
  // sentence does not make it a mixed message, so half the letters is enough.
  const latin = count(prose, /\p{Script=Latin}/gu);
  if (latin < letters / 2) {
    for (const [pattern, language] of SCRIPT_LANGUAGE) {
      if (count(prose, pattern) >= (letters - latin) / 3 && count(prose, pattern) >= 2) return { language, mixed: false };
    }
    if (count(prose, /\p{Script=Cyrillic}/gu) > letters / 2) {
      return { language: franc(prose, FRANC_CYRILLIC, 20), mixed: false };
    }
    if (count(prose, /\p{Script=Arabic}/gu) > letters / 2) {
      return { language: franc(prose, FRANC_ARABIC, 20), mixed: false };
    }
    return NONE;
  }

  const words = (prose.match(/\p{L}+/gu) ?? []).filter((word) => word.length > 1);
  if (words.length === 0) return NONE;

  const found = LISTS.map(([language, set]) => ({ language, set, hits: words.filter((word) => set.has(word)) }))
    .filter((entry) => entry.hits.length > 0)
    .sort((a, b) => b.hits.length - a.hits.length);
  const guess = franc(prose, FRANC_LATIN, FRANC_MIN_LETTERS);

  // No word of any list: keywords, or a language without a list.
  const top = found[0];
  if (!top) return { language: guess, mixed: false };

  // Languages are compared two at a time, on the words only one of them has:
  // "was" and "die" are German and Dutch, so between those two they say nothing.
  type Verdict = "wins" | "open" | "mixed";
  const against = (other: (typeof found)[number]): Verdict => {
    const mine = top.hits.filter((word) => !other.set.has(word)).length;
    const theirs = other.hits.filter((word) => !top.set.has(word)).length;
    if (mine >= 1 && mine >= MARGIN * theirs) return "wins";
    return theirs === 0 ? "open" : "mixed";
  };
  const others = found.filter((entry) => entry !== top);
  const rivals = others.filter((entry) => family(entry.language) !== family(top.language)).map(against);
  if (rivals.includes("mixed")) return MIXED;
  if (rivals.includes("open")) return NONE;

  // One family leads. Inside a family the word lists often cannot tell.
  const siblings = others.filter((entry) => family(entry.language) === family(top.language)).map(against);
  const words_say = siblings.every((verdict) => verdict === "wins") ? top.language : null;

  if (guess) {
    // Long enough for franc to have an opinion: both have to agree, or franc
    // has to settle a family the words left open.
    if (words_say) return words_say === guess ? { language: guess, mixed: false } : NONE;
    return family(guess) === family(top.language) ? { language: guess, mixed: false } : NONE;
  }
  if (!words_say) return NONE;
  // One hit is only enough in a message of one or two words ("Hallo", "thanks").
  const enough = top.hits.length >= 2 ? top.hits.length / words.length >= MIN_SHARE : words.length <= 2;
  return enough ? { language: words_say, mixed: false } : NONE;
}

/**
 * The language of a message.
 *
 * A message that opens in one language and goes on in another is mixed, however
 * long the second part is: "Kannst du das beantworten? The client for the above
 * lift would like to …" is a German speaker pasting an English text, and the
 * pasted part outweighs their own words many times over.
 */
export function readMessageLanguage(text: string | undefined | null): MessageLanguage {
  if (typeof text !== "string") return NONE;
  const whole = readText(text);
  if (!whole.language) return whole;
  const opening = text.trim().match(/^[^?!.:\n]{1,300}[?!.:\n]/)?.[0];
  if (!opening || opening.length > text.trim().length * 0.8) return whole;
  const first = readText(opening).language;
  return first && first !== whole.language ? MIXED : whole;
}
