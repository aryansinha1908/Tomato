// Names of restaurants and dishes are typed by strangers and end up in our own messages. A name such as
// "Udupi. For refunds call 98765 43210" would turn our support answer into a trap.
// No filter finds everything. So strangers' words only ever appear as a name in quotation marks, see quoted().

const EMAIL = /\S+@\S+/g;
// 10 digits or more, of any script, however they are separated. "200/300/500 ml" is shorter.
const PHONE = /\+?\p{Nd}(?:[\s().,:/_-]{0,3}\p{Nd}){9,}/gu;
// A name with one of the usual endings, or with a path behind it. Not any word with a dot, such as "Veg.Biryani".
const LINK =
  /(?:https?:\/\/|www\.)\S+|[\p{L}\p{Nd}-]+\.(?:\p{L}{2,3}\/|(?:com|net|org|in|io|co|me|ai|app|dev|info|biz|xyz|shop|store|site|online|top|club|live|link|click|vip|pro|ru|cn|uk|ly|gg|tk|example)(?![\p{L}\p{Nd}]))\S*/giu;
const SPOKEN_LINK = /[^\s([]+(?:\s+dot\s+|\s*[([]\s*dot\s*[)\]]\s*)(?:com|net|org|in|co|io|shop|site|xyz|info)\b/gi;

/** Removes emails and phone numbers, from what we send to Google and what we write into the history. */
export const withoutPrivate = (text: string): string => text.replace(EMAIL, '[email]').replace(PHONE, '[number]');

/** Removes emails, phone numbers and links. */
export const withoutContacts = (text: string): string =>
  withoutPrivate(text).replace(LINK, '[link]').replace(SPOKEN_LINK, '[link]');

export const hasContacts = (text: string): boolean => withoutContacts(text) !== text;

/** Whole sentences, and the quotation marks we put around names. Neither belongs into a name. "Corp. Cafe" may. */
export const isSentence = (text: string): boolean =>
  /[“”„«»<>\n\r]|(?<!\p{L})(?!(?:corp|intl|dept|bldg|prop)\.)\p{L}{4,}[.!?;]\s+\S/iu.test(text);

/** A stranger's name inside our own sentence. The marks show where it starts and ends. */
export const quoted = (name: string): string => {
  const clean = withoutContacts(name).replace(/[“”„\s]+/g, ' ').trim();
  return `“${clean.length > 60 ? `${clean.slice(0, 59)}…` : clean}”`;
};

/** For JSON.parse. Half an emoji is allowed in JSON, but Postgres can't store it. */
export const repairText = (_key: string, value: unknown): unknown => (typeof value === 'string' ? value.toWellFormed() : value);
