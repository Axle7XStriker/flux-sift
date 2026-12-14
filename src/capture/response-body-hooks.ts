import type { RequestCapture } from './request-capture';

// Detect Response operations that consume or replace a body outside the tracked stream reads.
export function installResponseBodyHooks(
  captureByStream: WeakMap<ReadableStream<unknown>, RequestCapture>,
  recordingGeneration: () => string | null,
): void {
  // Wrap methods here so Response instances retain their identity and native internal slots.
  const responseProto = Response.prototype;
  // Keep the native clone for delegation after installing its wrapper.
  const clone = responseProto.clone;

  // Let the application clone the response and stop measuring that body.
  responseProto.clone = function (...args) {
    if (recordingGeneration() === null) return clone.apply(this, args);
    // Identify the original body before cloning can replace it.
    const body = this.body;
    // Only tracked bodies need attribution to the outer clone operation.
    const state = body && captureByStream.get(body);
    if (!body || !state) return clone.apply(this, args);
    // Native clone may call the public tee method while creating its branches.
    captureByStream.delete(body);
    // On failure the original body still belongs to the application and can be read later.
    let out: Response;
    try {
      out = clone.apply(this, args);
    } catch (error) {
      captureByStream.set(body, state);
      throw error;
    }
    state.finish({ kind: 'unsupported-consumption', reason: 'clone' });
    return out;
  };

  // Observe whole-body methods without reading the body independently.
  function wrapBodyMethod<R>(native: (this: Response) => Promise<R>) {
    // Delegate a whole-body read to its native method.
    return function (this: Response, ...args: []) {
      if (recordingGeneration() === null) return native.apply(this, args);
      // Capture status belongs to the body the app is about to consume.
      const state = this.body && captureByStream.get(this.body);
      // A repeat read of a used body cannot take ownership from the active reader.
      const wasUsed = state && this.bodyUsed;
      // Preserve the native read promise and its rejection.
      const promise = native.apply(this, args);
      if (state && !wasUsed && this.bodyUsed) {
        state.finish({ kind: 'unsupported-consumption', reason: 'body-method' });
      }
      return promise;
    };
  }

  responseProto.text = wrapBodyMethod(responseProto.text);
  responseProto.json = wrapBodyMethod(responseProto.json);
  responseProto.arrayBuffer = wrapBodyMethod(responseProto.arrayBuffer);
  responseProto.blob = wrapBodyMethod(responseProto.blob);
  responseProto.formData = wrapBodyMethod(responseProto.formData);
  if (typeof responseProto.bytes === 'function')
    responseProto.bytes = wrapBodyMethod(responseProto.bytes);
}
