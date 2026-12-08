// Fetch reads inherited dictionary members too. Leave accessors to native fetch.
export function hasRequestInitAccessor(init: RequestInit | undefined, key: keyof RequestInit): boolean {
  let object: object | null = init ?? null;
  while (object !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor) return !('value' in descriptor);
    object = Object.getPrototypeOf(object);
  }
  return false;
}
