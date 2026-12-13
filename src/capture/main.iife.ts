import { chatgptAdapter } from '../providers/chatgpt';
import { RECORDING_EVENT } from '../shared/messages';
import { initializeCapture } from './index';

const dispatch = window.dispatchEvent.bind(window);
const RecordingQuery = FocusEvent;
const createReply = document.createTextNode.bind(document);
initializeCapture(chatgptAdapter, () => {
  // DOM nodes share their contents across worlds. A missing bridge leaves the reply empty.
  const reply = createReply('');
  dispatch(new RecordingQuery(RECORDING_EVENT, { relatedTarget: reply }));
  return reply.data || null;
});
