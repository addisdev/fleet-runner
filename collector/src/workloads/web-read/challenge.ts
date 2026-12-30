/**
 * Whether a page is asking for proof of a person instead of showing itself.
 *
 * A challenge is the site saying no to a reader like this one, so all this file
 * does is recognise it. Nothing here, or in its caller, tries to answer one.
 */

/** On the main document, these mean "not for you" or "not now". */
export const REFUSED_STATUS = new Set([401, 403, 429, 503]);

/** Below this much visible text, a captcha frame is the page rather than a form's guard. */
const MAIN_CONTENT_CHARS = 600;

const TITLES = /^\s*(just a moment\b|attention required! \| cloudflare|verify(ing)? (that )?you are (a )?human|are you a robot|robot check|checking your browser)/i;

const CAPTCHA_FRAME =
  /^https?:\/\/([\w-]+\.)*(challenges\.cloudflare\.com|hcaptcha\.com|captcha-delivery\.com|arkoselabs\.com|funcaptcha\.com)\/|^https?:\/\/([\w-]+\.)*(google\.com|recaptcha\.net)\/recaptcha\//i;

export function challengeUrl(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  return path.startsWith("/sorry/") ? "a human check (a /sorry/ address)" : null;
}

export type Built = { url: string; title: string; html: string; text: string; frames: string[] };

/** Why the built page is a challenge, or null when it is a page. */
export function challengeIn(page: Built): string | null {
  const byUrl = challengeUrl(page.url);
  if (byUrl) return byUrl;
  if (TITLES.test(page.title)) return `a human check (titled "${page.title.trim().slice(0, 60)}")`;
  // Only inside a tag or a script, so an article about these is still a page.
  // `cf-chl-widget` is the id of the box an ordinary contact form embeds, so it
  // is left to the frame rule below.
  if (/<[^>]*\bcf-chl-(?!widget)|\b_cf_chl_opt\b\s*[=.]/.test(page.html)) return "a human check (cf-chl)";
  // An invisible badge asks nobody anything, and a form at the foot of an
  // article does not make the article a challenge.
  const captcha = page.frames.some((f) => CAPTCHA_FRAME.test(f) && !/[?&]size=invisible\b/.test(f));
  if (captcha && page.text.trim().length < MAIN_CONTENT_CHARS) return "a human check (a captcha is the page)";
  return null;
}
