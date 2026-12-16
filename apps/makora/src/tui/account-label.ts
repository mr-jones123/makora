// The status row's account label: how much of the current login's plan is used, and a warning when it must log in again.
import type { MakoraApp } from "../app.ts";
import type { AccountSummary, PlanUsage } from "../auth/types.ts";
import { fetchPlanUsage } from "../auth/usage.ts";
import { FAKE_MODEL } from "../models.ts";

/** The label and whether it shows in the warning color. */
export interface AccountLabel {
	readonly text: string;
	/** The grant ends within `GRANT_WARNING_MS`: the user has to log in again soon. */
	readonly warn: boolean;
}

/** How long before a grant ends the label turns to the warning color. */
export const GRANT_WARNING_MS = 5 * 24 * 60 * 60 * 1000;

/**
 * The label of `providerId`'s active account among `accounts`: its fullest plan usage window, such as `7d 59%`, and
 * `login expires soon · /login` when its grant ends within `GRANT_WARNING_MS`. Undefined when the provider has no active
 * account. Which account it is stays out of the row, where it crowded out the context gauge; `/accounts` shows it.
 */
export function accountLabel(
	accounts: readonly AccountSummary[],
	providerId: string,
	usage: PlanUsage | undefined,
	now: number,
): AccountLabel | undefined {
	const account = accounts.find((candidate) => candidate.providerId === providerId && candidate.active);
	if (account === undefined) return undefined;
	const fullest =
		usage?.providerId === providerId
			? usage.windows.reduce<PlanUsage["windows"][number] | undefined>(
					(best, window) => (best === undefined || window.usedPercent > best.usedPercent ? window : best),
					undefined,
				)
			: undefined;
	const warn = account.grantExpiresAt !== undefined && account.grantExpiresAt - now < GRANT_WARNING_MS;
	const parts = [
		...(fullest === undefined ? [] : [`${fullest.label} ${Math.round(fullest.usedPercent)}%`]),
		...(warn ? ["login expires soon · /login"] : []),
	];
	return { text: parts.join(" · "), warn };
}

/** The status row's label for the shown model's provider, read again by `refresh` and with fresh usage by `refreshUsage`. */
export class AccountStatus {
	readonly #app: MakoraApp;
	#label: AccountLabel | undefined;
	#usage: PlanUsage | undefined;

	constructor(app: MakoraApp) {
		this.#app = app;
	}

	/** The label as last read; undefined before the first read. */
	get label(): AccountLabel | undefined {
		return this.#label;
	}

	/** Read `provider`'s accounts again and update the label; nothing without a provider. */
	refresh(provider: string | undefined): void {
		if (provider === undefined) return;
		void this.#app.auth
			.accounts(provider)
			.then(async (accounts) => {
				const label = accountLabel(accounts, provider, this.#usage, Date.now());
				if (label !== undefined) this.#label = label;
				else if (provider === FAKE_MODEL.provider) this.#label = { text: "fake model", warn: false };
				else {
					const check = await this.#app.models.checkAuth(provider);
					this.#label = {
						text:
							check === undefined
								? "not logged in · /login"
								: `${check.type === "api_key" ? "api key" : "oauth"}${check.source ? ` · ${check.source}` : ""}`,
						warn: check === undefined,
					};
				}
			})
			.catch(() => {
				// Both reads go through auth.json; a corrupt or unreadable file is the failure the user can fix.
				this.#label = { text: "auth file unreadable", warn: true };
			});
	}

	/** Fetch `provider`'s plan usage, then refresh the label with it. */
	async refreshUsage(provider: string | undefined): Promise<void> {
		if (provider === undefined || provider === FAKE_MODEL.provider) return;
		try {
			this.#usage = await fetchPlanUsage(this.#app.models, this.#app.auth, provider);
		} catch {
			// Plan usage is a network read; without it the label just has no usage window.
			this.#usage = undefined;
		}
		this.refresh(provider);
	}
}
