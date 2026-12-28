import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Paperclip } from 'lucide-react';
import { sessionApi } from '../../services/api';

interface Props {
  sessionId: string;
  chatId: string;
  messageId: string;
  type: string;
  filename?: string;
  onMediaLoad: () => void;
}

// The parent keys this component by session, chat and message. Keep each temporary
// URL local to its bubble so leaving a conversation frees the decoded files.
export function ChatAttachment({ sessionId, chatId, messageId, type, filename, onMediaLoad }: Props) {
  const { t } = useTranslation();
  const [state, setState] = useState<'idle' | 'loading' | 'failed' | { url: string; mime: string }>('idle');
  const request = useRef<AbortController | null>(null);
  const url = useRef<string | null>(null);

  useEffect(() => () => {
    request.current?.abort();
    if (url.current) URL.revokeObjectURL(url.current);
  }, []);

  async function load() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setState('loading');
    try {
      const file = await sessionApi.loadChatAttachment(sessionId, chatId, messageId, controller.signal);
      if (controller.signal.aborted) return;
      url.current = URL.createObjectURL(file);
      setState({ url: url.current, mime: file.type });
    } catch {
      if (!controller.signal.aborted) setState('failed');
    } finally {
      request.current = null;
    }
  }

  if (typeof state === 'string') {
    return <button type="button" className="message-media-omitted" onClick={() => void load()} disabled={state === 'loading'}>
      {state === 'loading' ? <Loader2 size={14} className="animate-spin" /> : <Paperclip size={14} />}
      {state === 'failed' ? t('chats.status.mediaUnavailable') + ' · ' + t('common.retry') : filename || t('chats.media.omitted')}
    </button>;
  }
  const { url: src, mime } = state;
  if ((type === 'image' || type === 'sticker') && mime.startsWith('image/')) {
    return <a className="message-media-image" href={src} target="_blank" rel="noopener noreferrer">
      <img className="chat-image-media" src={src} alt={filename || t('chats.media.image')} onLoad={onMediaLoad} />
    </a>;
  }
  if (type === 'video' && mime.startsWith('video/')) {
    return <video className="chat-video-media" src={src} controls onLoadedData={onMediaLoad} />;
  }
  if ((type === 'audio' || type === 'voice') && mime.startsWith('audio/')) {
    return <audio className="chat-audio-media" src={src} controls />;
  }
  return <a className="chat-document-media" href={src} download={filename || messageId}>
    <Paperclip size={14} /> {filename || t('chats.downloadDocument')}
  </a>;
}
