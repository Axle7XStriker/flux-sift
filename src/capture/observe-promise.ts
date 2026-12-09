// Tap promise settlement and return the original promise to the caller.
export function observePromise<T>(p: Promise<T>, onOK: (value: T) => void, onErr: () => void): Promise<T> {
  p.then(
    (v) => {
      try {
        onOK(v);
      } catch {}
    },
    () => {
      try {
        onErr();
      } catch {}
    },
  );
  return p;
}
