import {
  parseEjson,
  renderBson,
  type BsonDisplayMode,
  type EjsonEnvelope,
} from '../shared/ejson/index.js';

export function envelopeParts(envelope: EjsonEnvelope, mode: BsonDisplayMode, target: 'result' | 'console') {
  if (envelope.truncated) {
    return {
      text: envelope.ejson,
      highlight: /^\s*[{[]/u.test(envelope.ejson),
      suffix: `\n… truncated preview (${formatBytes(envelope.byteSize)} original)`,
    };
  }
  try {
    const value = parseEjson(envelope);
    return {
      text: renderBson(value, mode, target === 'result'),
      highlight: target === 'result' || typeof value !== 'string',
      suffix: '',
    };
  } catch {
    return { text: envelope.ejson, highlight: false, suffix: '' };
  }
}

export function renderQueryEnvelope(envelope: EjsonEnvelope, mode: BsonDisplayMode, pretty: boolean): string {
  const { text, suffix } = envelopeParts(envelope, mode, pretty ? 'result' : 'console');
  return text + suffix;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
