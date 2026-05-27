type Handler<T> = (payload: T) => void;

export class EventBus<Events extends object> {
  private readonly handlers = new Map<keyof Events, Set<Handler<Events[keyof Events]>>>();

  on<K extends keyof Events>(event: K, handler: Handler<Events[K]>): () => void {
    const bucket = this.handlers.get(event) ?? new Set();
    bucket.add(handler as Handler<Events[keyof Events]>);
    this.handlers.set(event, bucket);

    return () => {
      bucket.delete(handler as Handler<Events[keyof Events]>);
    };
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const bucket = this.handlers.get(event);
    if (!bucket) return;

    for (const handler of bucket) {
      handler(payload);
    }
  }
}
