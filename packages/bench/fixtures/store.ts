interface Item {
  readonly id: string;
  name: string;
  price: number;
  tags?: readonly string[];
}

type Filter<T extends Item = Item> = (item: T, index: number) => boolean;

interface SelectOptions<T extends Item> {
  limit?: number;
  filter?: Filter<T>;
}

/** Collects the items that pass `filter`, each id once. */
function select<T extends Item>(items: Iterable<T>, options: SelectOptions<T> = {}): Map<string, T> {
  const { limit = Infinity, filter = () => true } = options;
  const result: Map<string, T> = new Map<string, T>();
  let index: number = 0;
  for (const item of items) {
    if (result.size >= limit) break;
    if (filter(item, index++) && !result.has(item.id)) {
      result.set(item.id, item);
    }
  }
  return result;
}

class Store<T extends Item> {
  readonly name: string;
  readonly #items = new Map<string, T>();
  private listeners: Set<(item: T) => void> = new Set();

  constructor(name: string, items: readonly T[] = []) {
    this.name = name;
    for (const item of items) {
      this.add(item);
    }
  }

  get size(): number {
    return this.#items.size;
  }

  add(item: T): this {
    this.#items.set(item.id, item);
    for (const listener of this.listeners) {
      listener(item);
    }
    return this;
  }

  subscribe(listener: (item: T) => void): () => boolean {
    this.listeners.add(listener);
    return (): boolean => this.listeners.delete(listener);
  }

  price(filter?: Filter<T>): number {
    let sum = 0;
    for (const item of select<T>(this.#items.values(), { filter }).values()) {
      sum += item.price as number;
    }
    return sum;
  }

  toJSON(): { name: string; items: T[] } {
    return { name: this.name, items: [...this.#items.values()] satisfies T[] };
  }
}
