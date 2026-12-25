// Names of restaurants and dishes are typed by strangers and end up in our own messages. A name such as
// "Udupi. For refunds call 98765 43210" would turn our support answer into a trap.

const EMAIL = /\S+@\S+/g;
const PHONE = /(?<![\w-])\+?\d[\d\s()-]{7,}\d(?![\w-])/g;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+\.(?:com|net|org|in|io|co|app|info|biz|xyz|me|example)\b\S*/gi;

/** Removes emails, phone numbers and links. */
export const withoutContacts = (text: string): string =>
  text.replace(EMAIL, '[email]').replace(LINK, '[link]').replace(PHONE, '[number]');

export const hasContacts = (text: string): boolean => withoutContacts(text) !== text;
