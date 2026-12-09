// Fetch reads inherited dictionary members too. Leave accessors to native fetch.
export function hasRequestInitAccessor(init: RequestInit | undefined, key: keyof RequestInit): boolean {
  // Walk the prototype chain in the same lookup order as a fetch dictionary.
  let object: object | null = init ?? null;
  while (object !== null) {
    // Descriptors reveal getters without triggering page code during inspection.
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor) return !('value' in descriptor);
    object = Object.getPrototypeOf(object);
  }
  return false;
}
