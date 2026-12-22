/** Scriptable WebSocket double for live feed tests. */

export class FakeWebSocket {
    static instances: FakeWebSocket[] = [];

    static reset() {
        FakeWebSocket.instances = [];
    }

    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(public url: string) {
        FakeWebSocket.instances.push(this);
    }

    open() {
        this.onopen?.();
    }

    /** Deliver a server event as the browser would, as a JSON text frame. */
    receive(event: unknown) {
        this.onmessage?.({ data: JSON.stringify(event) });
    }

    close() {
        this.onclose?.();
    }
}
