// Clickable links in the transcript's plain text: bare URLs and [label](url) become OSC 8 hyperlinks where the
// terminal forwards them; otherwise the text stays as written. Assistant markdown already renders its own links.
import { getCapabilities, hyperlink } from "@earendil-works/pi-tui";

/** One bare URL or one [label](url). */
const LINK = /(https?:\/\/[^\s)\]\]]+)|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** `text` with bare URLs and markdown links as hyperlinks, label spaces held so a link wraps as one word. */
export function linkifyText(text: string): string {
	if (!getCapabilities().hyperlinks) return text;
	return text.replace(LINK, (_all, url?: string, label?: string, href?: string) =>
		url !== undefined ? hyperlink(url, url) : hyperlink(label!.replace(/ /g, "\u00a0"), href!),
	);
}
