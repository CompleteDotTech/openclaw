const { appendFileSync } = require('node:fs');
const WebSocket = require(process.env.CT_PROOF_WS_MODULE);
const send = WebSocket.prototype.send;
const expected = 'Vocabulary spellings: ["Veylora"]';

WebSocket.prototype.send = function (data, ...args) {
  const inspect = this.readyState === WebSocket.OPEN &&
    this.url === 'wss://api.openai.com/v1/realtime?intent=transcription' &&
    typeof data === 'string' && data.startsWith('{"type":"session.update",');
  const result = send.call(this, data, ...args);
  if (inspect) {
    const field = JSON.parse(data).session?.audio?.input?.transcription;
    const unexpected = !field || (Object.hasOwn(field, 'prompt') && field.prompt !== expected);
    appendFileSync(process.env.CT_PROOF_WIRE_FILE, JSON.stringify({
      model: field?.model === 'gpt-4o-transcribe' ? field.model : null,
      prompt: field?.prompt === expected ? expected : null,
      unexpected,
    }) + '\n');
  }
  return result;
};
