/**
 * PODA Core — the tokens of a whole plan, shared by its steps. What checking and concluding need is set apart before anybody starts, so that
 * the readers cannot leave the plan without an end.
 *
 * Three things that are not the same: what was measured, what is counted at its highest because nobody measured it, and what is only held
 * for a step that is still at work. The quota of an account is none of them: a provider's API does not tell it.
 */
export interface BudgetState {
	readonly total: number;
	readonly measured: number;
	/** Of steps whose provider gave no whole figure: all that they were given. */
	readonly assumed: number;
	readonly held: number;
	/** Set apart for the steps to come that check or conclude. */
	readonly reserved: number;
	readonly free: number;
}

export class PlanBudget {
	readonly #held = new Map<string, number>();
	readonly #reserved = new Map<string, number>();
	#measured = 0;
	#assumed = 0;

	constructor(
		readonly total: number,
		reserves: ReadonlyMap<string, number> = new Map(),
	) {
		for (const [id, tokens] of reserves) this.#reserved.set(id, tokens);
	}

	get state(): BudgetState {
		const sum = (values: Iterable<number>): number => [...values].reduce((all, one) => all + one, 0);
		const held = sum(this.#held.values());
		const reserved = sum(this.#reserved.values());
		return { total: this.total, measured: this.#measured, assumed: this.#assumed, held, reserved, free: Math.max(0, this.total - this.#measured - this.#assumed - held - reserved) };
	}

	/**
	 * What a step may spend, or 0 when it is less than `least` and it should not start. Nothing is taken yet. `others`: the least that each
	 * reader still to come needs, which is never offered to this one, not even to one with a reserve. What was spent already, also before
	 * going on with a plan, comes out of the reserves when nothing else is left.
	 */
	offer(id: string, most: number, least: number, others: readonly number[] = []): number {
		const { total, measured, assumed, held, reserved } = this.state;
		const own = this.#reserved.get(id);
		const free = total - measured - assumed - held - reserved;
		const mine = (own ?? 0) + free - others.reduce((all, one) => all + one, 0);
		const part = Math.min(most, mine, own === undefined ? Math.max(least, Math.floor(free / (others.length + 1))) : mine);
		return part < least ? 0 : part;
	}

	/** Holds for a step what it was offered. */
	take(id: string, part: number): void {
		if (this.#held.has(id)) throw new Error(`el paso ${id} ya tiene su parte`);
		this.#reserved.delete(id);
		this.#held.set(id, part);
	}

	/** A step ended: with what it was measured to spend, or null when some of it has no figure. Nothing is counted twice. */
	settle(id: string, spent: number | null): number {
		const held = this.#held.get(id);
		if (held === undefined) return 0;
		this.#held.delete(id);
		if (spent === null) this.#assumed += held;
		else this.#measured += spent;
		return spent ?? held;
	}

	/** A step that will not run gives back what was set apart for it. */
	skip(id: string): void {
		this.#reserved.delete(id);
	}

	/** What an earlier run of the same plan already spent. */
	earlier(measured: number, assumed: number): void {
		this.#measured += measured;
		this.#assumed += assumed;
	}
}
