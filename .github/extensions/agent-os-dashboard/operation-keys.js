function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

export class OperationKeyRegistry {
  constructor(generate = () => crypto.randomUUID()) {
    this.generate = generate;
    this.keys = new Map();
  }

  fingerprint(action, input) {
    return JSON.stringify(canonical({ action, input }));
  }

  keyFor(action, input) {
    const fingerprint = this.fingerprint(action, input);
    let key = this.keys.get(fingerprint);
    if (!key) {
      key = `dashboard:${action}:${this.generate()}`;
      this.keys.set(fingerprint, key);
    }
    return key;
  }

  clear(action, input) {
    this.keys.delete(this.fingerprint(action, input));
  }
}
