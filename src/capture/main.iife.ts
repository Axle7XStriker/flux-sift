import { chatgptAdapter } from '../providers/chatgpt';
import { RECORDING_CHANGED_EVENT, RECORDING_EVENT, RECORDING_PENDING } from '../shared/messages';
import { initializeCapture } from './index';

const dispatch = window.dispatchEvent.bind(window);
const RecordingQuery = FocusEvent;
const createReply = document.createTextNode.bind(document);
const readReply = Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data')?.get;
const apply = Reflect.apply;
const schedule = window.setTimeout.bind(window);
const now = performance.now.bind(performance);

function queryRecording(): string | null | undefined {
  // DOM nodes share their contents across worlds. A missing bridge leaves the reply empty.
  const reply = createReply('');
  dispatch(new RecordingQuery(RECORDING_EVENT, { relatedTarget: reply }));
  const answer: unknown = readReply && apply(readReply, reply, []);
  if (answer === RECORDING_PENDING) return undefined;
  return typeof answer === 'string' && answer ? answer : null;
}

async function waitForRecording(): Promise<string | null> {
  const deadline = now() + 250;
  while (now() < deadline) {
    const generation = queryRecording();
    if (generation !== undefined) return generation;
    await new Promise<void>((resolve) => schedule(resolve, 10));
  }
  return null;
}

initializeCapture(chatgptAdapter, queryRecording, waitForRecording,
  (listener) => window.addEventListener(RECORDING_CHANGED_EVENT, listener));
