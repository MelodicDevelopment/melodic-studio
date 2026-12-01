/**
 * The web addresses of an agent's last message as buttons, where the session waits on the user
 * (the session's "Needs you" line, its card). What a button says comes from the address
 * (`linkLabel`), and the address itself is its tooltip.
 */
import { html } from '@melodicdev/core/template';
import { linkLabel } from '../../shared/links';

/** How many links get a button of their own; the rest are behind "+N more". */
export const LINKS_SHOWN = 2;

export function linkButtons(urls: readonly string[], open: (url: string) => void, more: () => void, moreTitle: string) {
	if (!urls.length) {
		return '';
	}
	const rest = urls.length - LINKS_SHOWN;
	return html`
		${urls.slice(0, LINKS_SHOWN).map((url) => html`<ml-button class="link" variant="outline" size="sm" title=${`Open ${url} in your browser`} @ml:click=${() => open(url)}><ml-icon slot="icon-start" icon="arrow-square-out"></ml-icon>${linkLabel(url)}</ml-button>`)}
		${rest > 0 ? html`<ml-button class="link more" variant="ghost" size="sm" title=${moreTitle} @ml:click=${more}>+${rest} more</ml-button>` : ''}
	`;
}
