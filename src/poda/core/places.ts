/** PODA Core — how many works each agent has at once, whoever asks for them: `idu_do` directly or a step of a plan. */
export class Places {
	readonly #busy = new Map<string, number>();
	readonly #waiting = new Set<() => void>();

	busy(alias: string): number {
		return this.#busy.get(alias) ?? 0;
	}

	take(alias: string, most: number): boolean {
		if (this.busy(alias) >= most) return false;
		this.#busy.set(alias, this.busy(alias) + 1);
		return true;
	}

	free(alias: string): void {
		this.#busy.set(alias, Math.max(0, this.busy(alias) - 1));
		const waiting = [...this.#waiting];
		this.#waiting.clear();
		for (const wake of waiting) wake();
	}

	/** The next time that any place is given back. Who no longer waits for it has to `leave`. */
	wait(): { readonly freed: Promise<void>; readonly leave: () => void } {
		let wake: () => void = () => {};
		const freed = new Promise<void>((resolve) => (wake = resolve));
		this.#waiting.add(wake);
		return { freed, leave: () => void this.#waiting.delete(wake) };
	}

	/** How many wait. */
	get waiting(): number {
		return this.#waiting.size;
	}
}
