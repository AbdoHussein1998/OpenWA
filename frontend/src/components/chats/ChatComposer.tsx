import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  FileText,
  Loader2,
  Paperclip,
  RotateCcw,
  Search,
  Send,
  Smile,
  X,
} from 'lucide-react';

import {
  isAgentTemplateQuotaError,
  messageApi,
  templateApi,
  type AgentTemplateQuotaError,
  type Chat,
  type MessageTemplate,
  type MessageType,
} from '../../services/api';
import { mergeOrAppend, type ChatMessageView } from '../../utils/chatMessages';
import { promoteChatWithSnippet } from '../../utils/chatList';
import {
  buildMediaSendPayload,
  buildOptimisticMetadata,
  quotedIdOf,
} from '../../utils/composerSend';
import { messagesQueryKey, useChatMessagesActions } from '../../hooks/useChatMessages';
import { useRole } from '../../hooks/useRole';
import { useToast } from '../../hooks/useToast';
import type { ScrollDirection } from '../../utils/scrollDecision';

const messageTypeFromMime = (mimetype: string): MessageType => {
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('video/')) return 'video';
  if (mimetype.startsWith('audio/')) return 'audio';
  return 'document';
};

const MEDIA_UPLOAD_MAX_BYTES = 18 * 1024 * 1024;
const TEMPLATE_PLACEHOLDER_PATTERN = /\{\{\s*([\w.-]+)\s*\}\}|\{(\w+)\}/g;

export interface StagedAttachment {
  file: File;
  base64: string;
  mimetype: string;
  filename: string;
}

interface ChatComposerProps {
  selectedSessionId: string;
  activeChat: Chat;
  replyingTo: ChatMessageView | null;
  setReplyingTo: Dispatch<SetStateAction<ChatMessageView | null>>;
  onMessageAppended: (direction: ScrollDirection) => void;
  setChats: Dispatch<SetStateAction<Chat[]>>;
  messageInput: string;
  setMessageInput: Dispatch<SetStateAction<string>>;
  attachment: StagedAttachment | null;
  setAttachment: Dispatch<SetStateAction<StagedAttachment | null>>;
  previewUrl: string | null;
  setPreviewUrl: Dispatch<SetStateAction<string | null>>;
}

interface SavedDraftSnapshot {
  text: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

function extractTemplatePlaceholders(template: MessageTemplate): string[] {
  const source = [template.header, template.body, template.footer]
    .filter((segment): segment is string => segment != null && segment.length > 0)
    .join('\n\n');

  const keys = new Set<string>();
  for (const match of source.matchAll(TEMPLATE_PLACEHOLDER_PATTERN)) {
    const key = match[1] ?? match[2];
    if (key) keys.add(key);
  }
  return Array.from(keys).sort();
}

function renderTemplateSegment(segment: string, vars: Record<string, string>): string {
  return segment.replace(
    TEMPLATE_PLACEHOLDER_PATTERN,
    (match, doubleKey: string | undefined, singleKey: string | undefined) => {
      const key = doubleKey ?? singleKey;
      if (key !== undefined && Object.prototype.hasOwnProperty.call(vars, key)) {
        return vars[key] ?? match;
      }
      return match;
    },
  );
}

function renderStoredTemplate(template: MessageTemplate, vars: Record<string, string>): string {
  return [template.header, template.body, template.footer]
    .filter((segment): segment is string => segment != null && segment.length > 0)
    .map(segment => renderTemplateSegment(segment, vars))
    .join('\n\n');
}

function compactTemplateVars(vars: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(vars).filter(([, value]) => value !== ''));
}

function formatRetryAfter(seconds: number | null): string | null {
  if (seconds === null || seconds <= 0) return null;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.ceil(minutes / 60)}h`;
}

function ChatComposer({
  selectedSessionId,
  activeChat,
  replyingTo,
  setReplyingTo,
  onMessageAppended,
  setChats,
  messageInput,
  setMessageInput,
  attachment,
  setAttachment,
  previewUrl,
  setPreviewUrl,
}: ChatComposerProps) {
  const { t } = useTranslation();
  const { canReadTemplates, canManageTemplates, canSendMessages } = useRole();
  const { error: showErrorToast, warning: showWarningToast } = useToast();
  const { appendMessage, removeMessage, updateMessage } = useChatMessagesActions();
  const queryClient = useQueryClient();

  const templatePickerId = useId();
  const emojiPickerId = useId();
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const templateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const emojiTriggerRef = useRef<HTMLButtonElement | null>(null);
  const templateSearchRef = useRef<HTMLInputElement | null>(null);
  const firstVarInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentReadSeq = useRef(0);
  const pendingCaretRef = useRef<{ start: number; end: number } | null>(null);

  // Per-chat in-memory snapshot of the draft hidden during template mode, plus optional restore offer after template send.
  const savedDraftByChatRef = useRef<Map<string, SavedDraftSnapshot>>(new Map());
  const chatScopeKey = `${selectedSessionId}:${activeChat.id}`;

  const [sending, setSending] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showTemplatePicker, setShowTemplatePicker] = useState(false);
  const [templateSearch, setTemplateSearch] = useState('');
  const [templateFocusedIdx, setTemplateFocusedIdx] = useState(0);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [templatesLoadError, setTemplatesLoadError] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState<MessageTemplate | null>(null);
  const [templateVars, setTemplateVars] = useState<Record<string, string>>({});
  const [templateQuotaError, setTemplateQuotaError] = useState<AgentTemplateQuotaError | null>(null);
  const [templateMissingWarn, setTemplateMissingWarn] = useState<string[]>([]);
  const [postSendDraftOffer, setPostSendDraftOffer] = useState<SavedDraftSnapshot | null>(null);
  const [failedDraftSnapshot, setFailedDraftSnapshot] = useState<string | null>(null);
  const [hasSavedDraft, setHasSavedDraft] = useState(false);

  const templatePlaceholders = useMemo(
    () => (selectedTemplate ? extractTemplatePlaceholders(selectedTemplate) : []),
    [selectedTemplate],
  );

  const effectiveTemplateVars = useMemo(() => compactTemplateVars(templateVars), [templateVars]);

  const renderedTemplateText = useMemo(
    () => (selectedTemplate ? renderStoredTemplate(selectedTemplate, effectiveTemplateVars) : ''),
    [effectiveTemplateVars, selectedTemplate],
  );

  const filteredTemplates = useMemo(() => {
    const q = templateSearch.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter(tpl =>
      [tpl.name, tpl.header, tpl.body, tpl.footer]
        .filter((s): s is string => Boolean(s))
        .some(s => s.toLowerCase().includes(q)),
    );
  }, [templateSearch, templates]);

  // Auto-grow the manual textarea cleanly from 1 line up to max(6 lines, ~30% viewport height).
  const resizeComposer = useCallback(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxPx = Math.min(180, Math.max(96, Math.floor(window.innerHeight * 0.3)));
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
    el.style.overflowY = el.scrollHeight > maxPx ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    resizeComposer();
  }, [messageInput, selectedTemplate, resizeComposer]);

  useEffect(() => {
    const el = composerInputRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => resizeComposer());
    ro.observe(el);
    return () => ro.disconnect();
  }, [resizeComposer]);

  // Restore caret position after exiting template mode back into the saved draft.
  useEffect(() => {
    if (selectedTemplate || !pendingCaretRef.current) return;
    const caret = pendingCaretRef.current;
    pendingCaretRef.current = null;
    const el = composerInputRef.current;
    if (el) {
      el.focus();
      try {
        el.setSelectionRange(caret.start, caret.end);
      } catch {
        /* ignore browsers that disallow selectionRange on certain states */
      }
    }
  }, [selectedTemplate, messageInput]);

  useEffect(() => {
    if (showTemplatePicker) {
      requestAnimationFrame(() => templateSearchRef.current?.focus());
    }
  }, [showTemplatePicker]);

  useEffect(() => {
    let cancelled = false;
    const loadTemplates = async () => {
      if (!canReadTemplates || !selectedSessionId) {
        setTemplates([]);
        setTemplatesLoadError(false);
        setLoadingTemplates(false);
        return;
      }

      setLoadingTemplates(true);
      setTemplatesLoadError(false);
      try {
        const result = await templateApi.list(selectedSessionId);
        if (!cancelled) {
          setTemplates(result);
        }
      } catch (err) {
        if (!cancelled) {
          setTemplates([]);
          setTemplatesLoadError(true);
          showErrorToast(
            t('chats.errors.loadTemplates', 'Unable to load templates'),
            err instanceof Error ? err.message : undefined,
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingTemplates(false);
        }
      }
    };

    void loadTemplates();
    return () => {
      cancelled = true;
    };
  }, [canReadTemplates, selectedSessionId, showErrorToast, t]);

  // Scope template mode, picker state, and post-send restore offers strictly to the current chat.
  useEffect(() => {
    setSelectedTemplate(null);
    setTemplateVars({});
    setTemplateQuotaError(null);
    setTemplateMissingWarn([]);
    setShowTemplatePicker(false);
    setShowEmojiPicker(false);
    setTemplateSearch('');
    setPostSendDraftOffer(null);
    setFailedDraftSnapshot(null);
    setHasSavedDraft(false);
  }, [activeChat.id, selectedSessionId]);

  useEffect(() => {
    if (canReadTemplates && canSendMessages) return;
    setSelectedTemplate(null);
    setTemplateVars({});
    setTemplateQuotaError(null);
    setTemplateMissingWarn([]);
    setShowTemplatePicker(false);
  }, [canReadTemplates, canSendMessages]);

  useEffect(() => {
    return () => {
      attachmentReadSeq.current += 1;
    };
  }, [activeChat.id]);

  // Close popovers cleanly on Escape and restore focus to trigger.
  useEffect(() => {
    if (!showEmojiPicker && !showTemplatePicker) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (showTemplatePicker) {
        setShowTemplatePicker(false);
        templateTriggerRef.current?.focus();
      } else if (showEmojiPicker) {
        setShowEmojiPicker(false);
        emojiTriggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showEmojiPicker, showTemplatePicker]);

  const popularEmojis = [
    '😀', '😂', '👍', '❤️', '🔥', '👏',
    '🙏', '🎉', '💡', '🤔', '😅', '😍',
    '😊', '😭', '😎', '😜', '🚀', '✨',
  ];

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (selectedTemplate) {
      showErrorToast(
        t(
          'chats.templates.attachmentNotAllowed',
          'Stored templates cannot be combined with attachments. Use the template as editable text first.',
        ),
      );
      return;
    }

    if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
      showErrorToast(t('chats.errors.fileTooLarge'));
      return;
    }

    setPreviewUrl(file.type.startsWith('image/') ? URL.createObjectURL(file) : null);

    const myRead = ++attachmentReadSeq.current;
    const reader = new FileReader();
    reader.onload = readEvent => {
      if (attachmentReadSeq.current !== myRead) return;
      const dataUrl = readEvent.target?.result as string;
      const base64Data = dataUrl.split(',')[1] ?? '';
      setAttachment({ file, base64: base64Data, mimetype: file.type, filename: file.name });
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveAttachment = () => {
    attachmentReadSeq.current += 1;
    setAttachment(null);
    setPreviewUrl(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleEmojiClick = (emoji: string) => {
    if (selectedTemplate) return;
    setMessageInput(previous => previous + emoji);
    setShowEmojiPicker(false);
    composerInputRef.current?.focus();
  };

  const handleTemplateSelect = (template: MessageTemplate) => {
    if (attachment || replyingTo) {
      showErrorToast(
        t(
          'chats.templates.incompatibleDraft',
          'Stored templates cannot be combined with an attachment or reply. Finish or clear the current draft first.',
        ),
      );
      return;
    }

    // Preserve the exact manual draft and caret position in memory — never wipe it!
    const el = composerInputRef.current;
    savedDraftByChatRef.current.set(chatScopeKey, {
      text: messageInput,
      selectionStart: el?.selectionStart ?? messageInput.length,
      selectionEnd: el?.selectionEnd ?? messageInput.length,
    });
    setHasSavedDraft(messageInput.trim().length > 0);

    const placeholders = extractTemplatePlaceholders(template);
    const initialVars = Object.fromEntries(placeholders.map(key => [key, '']));

    setSelectedTemplate(template);
    setTemplateVars(initialVars);
    setTemplateQuotaError(null);
    setTemplateMissingWarn([]);
    setPostSendDraftOffer(null);
    setShowTemplatePicker(false);
    setShowEmojiPicker(false);
    setTemplateSearch('');
  };

  const useTemplateAsEditableText = () => {
    if (!selectedTemplate) return;
    const saved = savedDraftByChatRef.current.get(chatScopeKey);
    if (saved && saved.text.trim().length > 0) {
      const confirmed = window.confirm(
        t('chats.templates.replaceDraftConfirm', {
          defaultValue: 'Replace your existing draft with this template text?',
        }),
      );
      if (!confirmed) return;
    }

    savedDraftByChatRef.current.delete(chatScopeKey);
    setHasSavedDraft(false);
    setMessageInput(renderedTemplateText);
    setSelectedTemplate(null);
    setTemplateVars({});
    setTemplateQuotaError(null);
    setTemplateMissingWarn([]);
    setShowTemplatePicker(false);
    pendingCaretRef.current = { start: renderedTemplateText.length, end: renderedTemplateText.length };
  };

  const cancelTemplateMode = () => {
    const saved = savedDraftByChatRef.current.get(chatScopeKey);
    savedDraftByChatRef.current.delete(chatScopeKey);
    setHasSavedDraft(false);
    setSelectedTemplate(null);
    setTemplateVars({});
    setTemplateQuotaError(null);
    setTemplateMissingWarn([]);
    setShowTemplatePicker(false);

    if (saved) {
      setMessageInput(saved.text);
      const start = saved.selectionStart ?? saved.text.length;
      const end = saved.selectionEnd ?? start;
      pendingCaretRef.current = { start, end };
    } else {
      pendingCaretRef.current = { start: messageInput.length, end: messageInput.length };
    }
  };

  const restorePostSendDraft = () => {
    if (!postSendDraftOffer) return;
    const draft = postSendDraftOffer;
    setPostSendDraftOffer(null);
    setMessageInput(draft.text);
    pendingCaretRef.current = {
      start: draft.selectionStart ?? draft.text.length,
      end: draft.selectionEnd ?? draft.text.length,
    };
  };

  const handleTemplateVariableChange = (key: string, value: string) => {
    setTemplateVars(previous => ({ ...previous, [key]: value }));
    setTemplateMissingWarn(previous => previous.filter(item => item !== key));
  };

  const handleSend = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSendMessages || !selectedSessionId || !activeChat || sending) return;

    const currentTemplate = selectedTemplate;
    const isTemplateSend = currentTemplate !== null;

    if (isTemplateSend && (attachment || replyingTo)) {
      showErrorToast(
        t(
          'chats.templates.incompatibleDraft',
          'Stored templates cannot be combined with an attachment or reply. Use the template as editable text first.',
        ),
      );
      return;
    }

    if (isTemplateSend) {
      const unresolved = templatePlaceholders.filter(key => !(templateVars[key] ?? '').trim());
      if (unresolved.length > 0) {
        setTemplateMissingWarn(unresolved);
        firstVarInputRef.current?.focus();
        return;
      }
    }

    const textToSend = isTemplateSend ? renderedTemplateText : messageInput.trim();
    if (!textToSend && !attachment) return;

    const currentAttachment = isTemplateSend ? null : attachment;
    const currentReplyingTo = isTemplateSend ? null : replyingTo;
    const currentTemplateVars = isTemplateSend ? { ...effectiveTemplateVars } : {};
    const manualSnapshot = !isTemplateSend ? messageInput : null;

    if (!isTemplateSend) {
      setMessageInput('');
      setFailedDraftSnapshot(null);
      handleRemoveAttachment();
      setReplyingTo(null);
    }

    setSending(true);
    const tempId = `temp_${Date.now()}`;
    const tempMessage: ChatMessageView = {
      id: tempId,
      chatId: activeChat.id,
      from: 'me',
      to: activeChat.id,
      body: currentAttachment
        ? currentAttachment.mimetype.startsWith('image/') ||
          currentAttachment.mimetype.startsWith('video/') ||
          currentAttachment.mimetype.startsWith('audio/')
          ? textToSend
          : currentAttachment.filename
        : textToSend,
      type: currentAttachment ? messageTypeFromMime(currentAttachment.mimetype) : 'text',
      direction: 'outgoing',
      status: 'pending',
      createdAt: new Date().toISOString(),
      metadata: buildOptimisticMetadata(currentAttachment, currentReplyingTo),
    };

    appendMessage(selectedSessionId, activeChat.id, tempMessage);
    onMessageAppended('outgoing');

    try {
      let result;
      if (isTemplateSend) {
        result = await messageApi.sendTemplate(selectedSessionId, {
          chatId: activeChat.id,
          templateId: currentTemplate.id,
          vars: currentTemplateVars,
        });
      } else if (currentAttachment) {
        const mime = currentAttachment.mimetype;
        const mediaType: 'image' | 'video' | 'audio' | 'document' = mime.startsWith('image/')
          ? 'image'
          : mime.startsWith('video/')
            ? 'video'
            : mime.startsWith('audio/')
              ? 'audio'
              : 'document';
        result = await messageApi.sendMedia(
          selectedSessionId,
          activeChat.id,
          mediaType,
          buildMediaSendPayload(
            currentAttachment,
            mediaType !== 'audio' ? textToSend : undefined,
            currentReplyingTo,
          ),
        );
      } else if (currentReplyingTo) {
        result = await messageApi.reply(selectedSessionId, {
          chatId: activeChat.id,
          quotedMessageId: quotedIdOf(currentReplyingTo)!,
          text: textToSend,
        });
      } else {
        result = await messageApi.sendText(selectedSessionId, activeChat.id, textToSend);
      }

      const sendKey = messagesQueryKey(selectedSessionId, activeChat.id);
      queryClient.setQueryData<ChatMessageView[]>(sendKey, (previous = []) => {
        const reconciled: ChatMessageView = {
          ...tempMessage,
          id: result.messageId,
          waMessageId: result.messageId,
          status: 'sent',
        };
        const echoAlreadyAdded = previous.some(
          message => message.id === result.messageId || message.waMessageId === result.messageId,
        );
        if (echoAlreadyAdded) {
          return mergeOrAppend(
            previous.filter(message => message.id !== tempId),
            reconciled,
          );
        }
        return previous.map(message => (message.id === tempId ? reconciled : message));
      });

      const snippet = currentAttachment ? `[${currentAttachment.mimetype.split('/')[0]}]` : textToSend;
      setChats(previousChats =>
        promoteChatWithSnippet(previousChats, activeChat.id, snippet, Math.floor(Date.now() / 1000)),
      );

      if (isTemplateSend) {
        const preservedDraft = savedDraftByChatRef.current.get(chatScopeKey);
        savedDraftByChatRef.current.delete(chatScopeKey);
        setHasSavedDraft(false);
        setSelectedTemplate(null);
        setTemplateVars({});
        setTemplateQuotaError(null);
        setTemplateMissingWarn([]);
        if (preservedDraft && preservedDraft.text.trim().length > 0) {
          setPostSendDraftOffer(preservedDraft);
        }
      }
    } catch (err) {
      if (isTemplateSend && isAgentTemplateQuotaError(err)) {
        removeMessage(selectedSessionId, activeChat.id, tempId);
        setTemplateQuotaError(err);
        const retryAfter = formatRetryAfter(err.retryAfterSeconds);
        showWarningToast(
          t('chats.templates.quotaReached', 'Template send limit reached'),
          retryAfter
            ? t('chats.templates.quotaRetry', {
                used: err.used24h,
                limit: err.templateSendLimit24h,
                retryAfter,
                defaultValue: `Used ${err.used24h} of ${err.templateSendLimit24h}. Try again in about ${retryAfter}.`,
              })
            : err.message,
        );
      } else {
        if (!isTemplateSend && manualSnapshot) {
          setFailedDraftSnapshot(manualSnapshot);
        }
        showErrorToast(t('chats.errors.send'), err instanceof Error ? err.message : undefined);
        updateMessage(selectedSessionId, activeChat.id, tempId, { status: 'failed' });
      }
    } finally {
      setSending(false);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleTemplateSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (filteredTemplates.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setTemplateFocusedIdx(idx => (idx + 1) % filteredTemplates.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setTemplateFocusedIdx(idx => (idx - 1 + filteredTemplates.length) % filteredTemplates.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filteredTemplates[templateFocusedIdx] ?? filteredTemplates[0];
      if (target) handleTemplateSelect(target);
    }
  };

  const retryAfterLabel = templateQuotaError ? formatRetryAfter(templateQuotaError.retryAfterSeconds) : null;
  const templateDisabledReason = !canReadTemplates
    ? undefined
    : !canSendMessages
      ? t('chats.noPermission')
      : attachment || replyingTo
        ? t('chats.templates.incompatibleShort', {
            defaultValue: 'Clear attachment or reply to use a stored template.',
          })
        : undefined;

  const templateButtonDisabled =
    !canReadTemplates || !canSendMessages || sending || Boolean(attachment || replyingTo || selectedTemplate);

  return (
    <>
      {postSendDraftOffer && !selectedTemplate && (
        <div className="template-draft-restore-banner" role="status">
          <span>
            {t('chats.templates.draftPreservedNotice', {
              defaultValue: 'Your previous draft was kept.',
            })}
          </span>
          <div className="banner-actions">
            <button type="button" className="btn-secondary btn-banner" onClick={restorePostSendDraft}>
              <RotateCcw size={14} aria-hidden="true" />
              {t('chats.templates.restoreDraft', { defaultValue: 'Restore previous draft' })}
            </button>
            <button
              type="button"
              className="btn-remove-attachment"
              onClick={() => setPostSendDraftOffer(null)}
              aria-label={t('common.close', 'Close')}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      {failedDraftSnapshot && !selectedTemplate && (
        <div className="template-draft-restore-banner template-draft-restore-banner--error" role="alert">
          <span>
            {t('chats.errors.sendFailedRestore', {
              defaultValue: 'Message failed to send. Your draft is saved to edit or resend.',
            })}
          </span>
          <div className="banner-actions">
            <button
              type="button"
              className="btn-secondary btn-banner"
              onClick={() => {
                setMessageInput(prev => (prev.trim() ? `${prev}\n${failedDraftSnapshot}` : failedDraftSnapshot));
                setFailedDraftSnapshot(null);
                composerInputRef.current?.focus();
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              {t('chats.templates.restoreDraft', { defaultValue: 'Restore previous draft' })}
            </button>
            <button
              type="button"
              className="btn-remove-attachment"
              onClick={() => setFailedDraftSnapshot(null)}
              aria-label={t('common.close', 'Close')}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      {attachment && (
        <div className="attachment-preview-banner">
          {previewUrl ? (
            <img src={previewUrl} alt={attachment.filename} className="preview-thumbnail" />
          ) : (
            <div className="preview-file-icon" aria-hidden="true">📎</div>
          )}
          <div className="preview-file-info">
            <span className="preview-filename" dir="auto">{attachment.filename}</span>
            <span className="preview-filesize">({(attachment.file.size / 1024).toFixed(1)} KB)</span>
          </div>
          <button
            type="button"
            className="btn-remove-attachment"
            onClick={handleRemoveAttachment}
            disabled={sending}
            aria-label={t('chats.removeAttachment', { defaultValue: 'Remove attachment' })}
          >
            <X size={18} />
          </button>
        </div>
      )}

      {showEmojiPicker && !selectedTemplate && (
        <div id={emojiPickerId} className="chats-emoji-picker" role="region" aria-label={t('chats.emojiTitle')}>
          <div className="emoji-grid">
            {popularEmojis.map(emoji => (
              <button
                key={emoji}
                type="button"
                className="emoji-btn"
                onClick={() => handleEmojiClick(emoji)}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>
      )}

      {showTemplatePicker && !selectedTemplate && (
        <div id={templatePickerId} className="chats-template-picker" role="region" aria-label={t('chats.templates.title', 'Templates')}>
          <div className="template-picker-header">
            <strong>{t('chats.templates.title', 'Templates')}</strong>
            {canManageTemplates && (
              <Link
                className="template-picker-create-link"
                to={`/templates?session=${encodeURIComponent(selectedSessionId)}`}
              >
                {t('templates.new', { defaultValue: 'Create template' })}
              </Link>
            )}
            <button
              type="button"
              className="btn-remove-attachment"
              onClick={() => {
                setShowTemplatePicker(false);
                templateTriggerRef.current?.focus();
              }}
              aria-label={t('common.close', 'Close')}
            >
              <X size={16} />
            </button>
          </div>

          {loadingTemplates ? (
            <div className="template-picker-loading" role="status">
              <Loader2 className="animate-spin" size={18} />
              <span>{t('chats.loadingTemplates', 'Loading templates…')}</span>
            </div>
          ) : templatesLoadError ? (
            <div className="template-picker-empty" role="alert">
              {t('chats.errors.loadTemplates', 'Unable to load templates')}
            </div>
          ) : templates.length === 0 ? (
            <div className="template-picker-empty">
              {t('chats.noTemplates', 'No templates available')}
            </div>
          ) : (
            <>
              <div className="template-picker-search">
                <Search size={15} aria-hidden="true" />
                <input
                  ref={templateSearchRef}
                  type="search"
                  value={templateSearch}
                  onChange={e => {
                    setTemplateSearch(e.target.value);
                    setTemplateFocusedIdx(0);
                  }}
                  onKeyDown={handleTemplateSearchKeyDown}
                  placeholder={t('chats.templates.searchPlaceholder', { defaultValue: 'Search templates…' })}
                  aria-label={t('chats.templates.searchPlaceholder', { defaultValue: 'Search templates…' })}
                />
              </div>
              {filteredTemplates.length === 0 ? (
                <div className="template-picker-empty">
                  {t('chats.templates.noMatches', { defaultValue: 'No templates match your search.' })}
                </div>
              ) : (
                <div className="template-picker-list" role="listbox" aria-label={t('chats.selectTemplate', 'Select template')}>
                  {filteredTemplates.map((template, idx) => {
                    const vars = extractTemplatePlaceholders(template);
                    const snippet = [template.header, template.body].filter(Boolean).join(' — ');
                    return (
                      <button
                        key={template.id}
                        type="button"
                        role="option"
                        aria-selected={idx === templateFocusedIdx}
                        className={`template-picker-item${idx === templateFocusedIdx ? ' focused' : ''}`}
                        onClick={() => handleTemplateSelect(template)}
                        onMouseEnter={() => setTemplateFocusedIdx(idx)}
                      >
                        <div className="template-picker-item-top">
                          <strong dir="auto">{template.name}</strong>
                          {vars.length > 0 && (
                            <span className="template-var-count">
                              {t('chats.templates.varCount', {
                                count: vars.length,
                                defaultValue: '{{count}} vars',
                              })}
                            </span>
                          )}
                        </div>
                        <span className="template-picker-item-preview" dir="auto">{snippet}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {selectedTemplate && (
        <div className="chats-template-selection" role="region" aria-label={selectedTemplate.name}>
          <div className="template-selection-header">
            <div className="template-selection-copy">
              <span className="template-selection-label">
                {t('chats.templates.selected', 'Stored template')}
              </span>
              <strong dir="auto">{selectedTemplate.name}</strong>
            </div>

            <div className="template-selection-actions">
              <button
                type="button"
                className="btn-secondary btn-banner"
                onClick={useTemplateAsEditableText}
                disabled={sending}
              >
                {t('chats.templates.useEditable', 'Use as editable text')}
              </button>
              <button
                type="button"
                className="btn-secondary btn-banner"
                onClick={cancelTemplateMode}
                disabled={sending}
                aria-label={t('common.cancel', 'Cancel')}
              >
                {t('common.cancel', 'Cancel')}
              </button>
            </div>
          </div>

          {hasSavedDraft && (
            <p className="template-draft-kept-note">
              {t('chats.templates.cancelRestoresDraft', {
                defaultValue: 'Your existing draft is saved. Cancel restores it unchanged.',
              })}
            </p>
          )}

          {templatePlaceholders.length > 0 && (
            <div className="template-variable-grid">
              {templatePlaceholders.map((key, idx) => {
                const isMissing = templateMissingWarn.includes(key);
                return (
                  <label key={key} className={`template-variable-field${isMissing ? ' is-missing' : ''}`}>
                    <span className="bidi-isolate">{`{{${key}}}`}</span>
                    <input
                      ref={idx === 0 ? firstVarInputRef : undefined}
                      type="text"
                      value={templateVars[key] ?? ''}
                      onChange={event => handleTemplateVariableChange(key, event.target.value)}
                      disabled={sending}
                      aria-invalid={isMissing ? 'true' : undefined}
                      placeholder={t('chats.templates.variablePlaceholder', 'Value')}
                    />
                  </label>
                );
              })}
            </div>
          )}

          {templateMissingWarn.length > 0 && (
            <p className="template-missing-alert" role="alert">
              {t('chats.templates.missingVariables', {
                defaultValue: 'Fill in all template placeholders before sending: {{vars}}',
                vars: templateMissingWarn.map(v => `{{${v}}}`).join(', '),
              })}
            </p>
          )}

          <div className="template-preview-box">
            <span className="template-preview-label">
              {t('chats.templates.preview', 'Template preview')}
            </span>
            <div className="template-preview-text" dir="auto">
              {renderedTemplateText}
            </div>
          </div>

          {templateQuotaError && (
            <div className="template-quota-warning" role="alert">
              <strong>{t('chats.templates.quotaReached', 'Template send limit reached')}</strong>
              <span>
                {t('chats.templates.quotaUsage', {
                  used: templateQuotaError.used24h,
                  limit: templateQuotaError.templateSendLimit24h,
                  defaultValue: `Used ${templateQuotaError.used24h} of ${templateQuotaError.templateSendLimit24h} stored-template sends in the rolling 24-hour window.`,
                })}
              </span>
              {retryAfterLabel && (
                <span>
                  {t('chats.templates.quotaRetryShort', {
                    retryAfter: retryAfterLabel,
                    defaultValue: `Retry in about ${retryAfterLabel}.`,
                  })}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {replyingTo && (
        <div className="replying-preview-banner">
          <div className="replying-preview-content">
            <div className="replying-to-title">
              {t('chats.replyingTo', {
                name:
                  replyingTo.direction === 'outgoing'
                    ? t('chats.you')
                    : activeChat.name || activeChat.id.split('@')[0],
              })}
            </div>
            <div className="replying-to-body" dir="auto">
              {replyingTo.type !== 'text' ? `[${replyingTo.type}]` : replyingTo.body}
            </div>
          </div>
          <button
            type="button"
            className="btn-close-reply"
            onClick={() => setReplyingTo(null)}
            disabled={sending}
            aria-label={t('chats.cancelReply', { defaultValue: 'Cancel reply' })}
          >
            <X size={18} />
          </button>
        </div>
      )}

      <footer className="room-input-footer">
        <form onSubmit={handleSend} className="input-form">
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileChange}
            style={{ display: 'none' }}
          />

          <div className="composer-tools">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={!canSendMessages || sending || Boolean(selectedTemplate)}
              className="btn-input-accessory"
              title={t('chats.attachTitle')}
              aria-label={t('chats.attachTitle')}
            >
              <Paperclip size={20} aria-hidden="true" />
            </button>

            <button
              ref={emojiTriggerRef}
              type="button"
              onClick={() => {
                setShowTemplatePicker(false);
                setShowEmojiPicker(previous => !previous);
              }}
              disabled={!canSendMessages || sending || Boolean(selectedTemplate)}
              className={`btn-input-accessory ${showEmojiPicker ? 'active' : ''}`}
              aria-expanded={showEmojiPicker}
              aria-controls={emojiPickerId}
              title={t('chats.emojiTitle')}
              aria-label={t('chats.emojiTitle')}
            >
              <Smile size={20} aria-hidden="true" />
            </button>

            {canReadTemplates && (
              <button
                ref={templateTriggerRef}
                type="button"
                onClick={() => {
                  setShowEmojiPicker(false);
                  setShowTemplatePicker(previous => !previous);
                }}
                disabled={templateButtonDisabled}
                className={`btn-template-trigger ${showTemplatePicker ? 'active' : ''}`}
                aria-expanded={showTemplatePicker}
                aria-controls={templatePickerId}
                aria-haspopup="listbox"
                title={templateDisabledReason ?? t('chats.templates.title', 'Templates')}
                aria-label={t('chats.templates.title', 'Templates')}
              >
                <FileText size={16} aria-hidden="true" />
                <span className="template-trigger-label">{t('chats.templates.title', 'Templates')}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="composer-entry">
            <textarea
              ref={composerInputRef}
              dir="auto"
              aria-label={
                selectedTemplate
                  ? t('chats.templates.preview', 'Template preview')
                  : t('chats.messagePlaceholder')
              }
              placeholder={
                canSendMessages
                  ? selectedTemplate
                    ? t('chats.templates.preview', 'Template preview')
                    : attachment
                      ? t('chats.captionPlaceholder')
                      : t('chats.messagePlaceholder')
                  : t('chats.noPermission')
              }
              value={selectedTemplate ? renderedTemplateText : messageInput}
              onChange={(event: ChangeEvent<HTMLTextAreaElement>) => {
                if (!selectedTemplate) {
                  setMessageInput(event.target.value);
                }
              }}
              onKeyDown={handleComposerKeyDown}
              readOnly={Boolean(selectedTemplate)}
              disabled={!canSendMessages || sending}
              className="message-text-input"
              rows={1}
            />

            <button
              type="submit"
              disabled={
                !canSendMessages ||
                sending ||
                (selectedTemplate
                  ? !renderedTemplateText.trim()
                  : !messageInput.trim() && !attachment)
              }
              className="btn-send-message"
              aria-label={
                selectedTemplate
                  ? t('chats.templates.send', 'Send template')
                  : t('chats.send')
              }
              title={
                selectedTemplate
                  ? t('chats.templates.send', 'Send template')
                  : t('chats.send')
              }
            >
              {sending ? (
                <Loader2 className="animate-spin" size={22} />
              ) : (
                <Send size={22} strokeWidth={2.25} aria-hidden="true" />
              )}
            </button>
          </div>
        </form>
      </footer>
    </>
  );
}

export default ChatComposer;
