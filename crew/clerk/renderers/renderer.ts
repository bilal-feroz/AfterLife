// What a Morning Report style is: a name, and a pure function from the
// night's facts to the report's three texts. A renderer only formats: every
// number it prints must come from the facts, every time it prints is shown in
// the report's time zone, and every fact it puts on the HTML page must be
// escaped. The look can change freely; the facts cannot.

import type { NightFacts } from "../facts.ts";

/** Discord's limit on one message, in characters. */
export const SHORT_MAX_LENGTH = 2000;

export type RenderedReport = {
  /** The report, written to `morning/<night>.md`. */
  markdown: string;
  /** One self-contained page with no external assets, written to `morning/<night>.html`. */
  html: string;
  /** A few lines for Discord, at most SHORT_MAX_LENGTH characters. */
  short: string;
};

/** How the report shows what the facts hold. */
export type RenderOptions = {
  /** The IANA zone every time is shown in (MORNING_REPORT_TZ). Default UTC. */
  timeZone: string;
};

export type Renderer = {
  /** The MORNING_REPORT_STYLE value that picks it: lower-case letters, digits and `-`. */
  name: string;
  /** Times in the facts are ISO; a renderer shows them in `options.timeZone` through `clockTime` (time.ts). */
  render(facts: NightFacts, options?: RenderOptions): RenderedReport;
};
