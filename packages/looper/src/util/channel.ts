// A minimal unbounded async channel, standing in for tokio's mpsc in the port.
//
// Senders never block. `receive()` resolves with the next value or `undefined`
// once the channel is closed and drained.

export class Channel<T> {
	private queue: T[] = [];
	private waiters: Array<(value: T | undefined) => void> = [];
	private closed = false;

	/** Send a value. Returns false (dropping the value) once the channel is closed. */
	send(value: T): boolean {
		if (this.closed) return false;
		const waiter = this.waiters.shift();
		if (waiter !== undefined) {
			waiter(value);
		} else {
			this.queue.push(value);
		}
		return true;
	}

	/** Await the next value; `undefined` means the channel closed and drained. */
	receive(): Promise<T | undefined> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		if (this.closed) return Promise.resolve(undefined);
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	/** Non-blocking receive; `undefined` when nothing is queued. */
	tryReceive(): T | undefined {
		return this.queue.shift();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const waiter of this.waiters.splice(0)) {
			waiter(undefined);
		}
	}

	get isClosed(): boolean {
		return this.closed;
	}
}
