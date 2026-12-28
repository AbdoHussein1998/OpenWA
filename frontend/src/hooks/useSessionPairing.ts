import { useState, useEffect, useCallback, useRef } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionApi, type Session } from '../services/api';
import { isValidPairingPhone } from '../utils/sessionForm';

export interface QrData {
  sessionId: string;
  sessionName: string;
  qrCode: string;
}

export interface UseSessionPairingArgs {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  reloadSessions: () => Promise<Session[]>;
}

export interface SessionPairing {
  qrData: QrData | null;
  qrError: string | null;
  pairingMode: boolean;
  phoneNumber: string;
  pairingCode: string | null;
  requestingPairing: boolean;
  pairingError: string | null;
  setPhoneNumber: (value: string) => void;
  selectPairingTab: (mode: boolean) => void;
  handleChangeNumber: () => void;
  handleGeneratePairingCode: () => Promise<void>;
  handleShowQR: (id: string) => Promise<void>;
  handleCloseQRModal: () => void;
  applyQrPush: (event: { sessionId: string; qrCode: string }) => void;
  dismissQrForSession: (sessionId: string) => void;
}

/**
 * Owns the QR / pairing-code modal: the six state vars behind it, the poll-while-open effect, and
 * the handlers that drive it. `phoneNumber`/`pairingCode`/`pairingError` live HERE rather than in an
 * extracted panel component, because the panel renders only while `pairingMode` is true — a
 * component that unmounts on every QR<->Phone tab toggle would discard whatever the operator had
 * typed. `Sessions.test.ts` pins this exact case.
 *
 * `applyQrPush` and `dismissQrForSession` are stable callbacks built on the FUNCTIONAL
 * `setQrData` form: reading `qrData` directly would make each a dependency of `applySessionResponse`
 * (held by the page's stop/force-kill/unlink handlers), rotating its identity for a reason none of
 * those callers care about.
 */
export function useSessionPairing({ sessions, sessionsRef, reloadSessions }: UseSessionPairingArgs): SessionPairing {
  const { t } = useTranslation();
  const [qrData, setQrData] = useState<QrData | null>(null);
  const [qrErrorState, setQrErrorState] = useState<{ sessionId: string; message: string } | null>(null);
  const [pairingMode, setPairingMode] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [requestingPairing, setRequestingPairing] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);

  const qrRevision = useRef(0);
  const openId = qrData?.sessionId;
  const status = sessions.find(s => s.id === openId)?.status;

  useEffect(() => {
    if (!openId) return;
    if (status !== 'qr_ready') {
      if (status !== 'initializing' && status !== 'authenticating') {
        setQrData(current => current?.sessionId === openId ? null : current);
        setQrErrorState(current => current?.sessionId === openId ? null : current);
      }
      return;
    }
    // A socket update can overtake a slow REST response. Never replace a newer QR,
    // reopen a closed modal, or show a code after the device has linked.
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      const revision = qrRevision.current;
      try {
        const qr = await sessionApi.getQR(openId);
        if (cancelled || revision !== qrRevision.current) return;
        if (qr.status && qr.status !== 'qr_ready') {
          await reloadSessions();
          return;
        }
        setQrErrorState(current => current?.sessionId === openId ? null : current);
        setQrData(current => current?.sessionId === openId && current.qrCode !== qr.qrCode
          ? {...current,qrCode:qr.qrCode} : current);
      } catch (err) {
        if (cancelled) return;
        const errStatus = (err as { status?: number })?.status;
        if (errStatus === 401 || errStatus === 403 || errStatus === 404) {
          cancelled = true;
          if (timer) clearInterval(timer);
          setQrErrorState({
            sessionId: openId,
            message: err instanceof Error && err.message ? err.message : t('common.errorGeneric'),
          });
          return;
        }
        await reloadSessions();
      } finally {
        inFlight = false;
      }
    };
    void poll();
    if (!cancelled) {
      timer = setInterval(() => void poll(), 5000);
    }
    return () => {cancelled = true; if (timer) clearInterval(timer);};
  }, [openId,status,reloadSessions,t]);

  const handleCloseQRModal = useCallback(() => {
    setQrData(null);
    setQrErrorState(null);
    setPairingMode(false);
    setPhoneNumber('');
    setPairingCode(null);
    setPairingError(null);
  }, []);

  // Shared by both pairing tabs: switching tabs always clears a stale error from the other tab.
  const selectPairingTab = useCallback((mode: boolean) => {
    setPairingMode(mode);
    setPairingError(null);
  }, []);

  const handleChangeNumber = useCallback(() => {
    setPairingCode(null);
    setPhoneNumber('');
  }, []);

  const handleGeneratePairingCode = async () => {
    // Guard against a second concurrent request: the button is disabled while in flight, but the
    // input's Enter handler is not, so a rapid double-Enter would otherwise fire overlapping POSTs.
    if (requestingPairing) return;
    if (!qrData || !phoneNumber.trim()) return;
    if (!isValidPairingPhone(phoneNumber)) {
      setPairingError(t('sessions.pairing.invalidPhone'));
      return;
    }
    try {
      setRequestingPairing(true);
      setPairingError(null);
      const res = await sessionApi.requestPairingCode(qrData.sessionId, phoneNumber.trim());
      setPairingCode(res.pairingCode);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : t('common.errorGeneric'));
    } finally {
      setRequestingPairing(false);
    }
  };

  const handleShowQR = async (id: string) => {
    const session = sessions.find(s => s.id === id);
    // Nothing to show for an already-connected session.
    if (session?.status === 'ready') return;
    const sessionName = session?.name || '';
    // Reset any pairing sub-state from a previous open so a freshly opened modal never shows a
    // stale code/phone belonging to a different session.
    setPairingMode(false);
    setPhoneNumber('');
    setPairingCode(null);
    setPairingError(null);
    // Show loading state immediately so the modal opens and polling starts
    // even before Chromium has finished initializing.
    setQrErrorState(null);
    setQrData({ sessionId: id, sessionName, qrCode: '' });
  };

  // Fill the open QR modal straight from the push — the REST endpoint 400s BY DESIGN until a QR
  // exists, so fetching it eagerly just spams the console with expected failures.
  const applyQrPush = useCallback((event: { sessionId: string; qrCode: string }) => {
    const state = sessionsRef.current.find(s=>s.id===event.sessionId)?.status;
    if (state !== 'qr_ready' && state !== 'initializing') return;
    qrRevision.current++;
    setQrErrorState(current => (current?.sessionId === event.sessionId ? null : current));
    setQrData(prev => prev?.sessionId === event.sessionId && prev.qrCode !== event.qrCode
      ? { ...prev, qrCode: event.qrCode } : prev);
  }, [sessionsRef]);

  // Clear the modal when the session that owned it stops, so it never hangs on a disconnected
  // session's stale code. Functional form deliberately: reading `qrData` here would make it a
  // dependency everywhere this is held (the page's stop/force-kill/unlink handlers).
  const dismissQrForSession = useCallback((sessionId: string) => {
    setQrErrorState(current => (current?.sessionId === sessionId ? null : current));
    setQrData(current => (current?.sessionId === sessionId ? null : current));
  }, []);

  return {
    qrData,
    qrError: qrErrorState && qrErrorState.sessionId === openId ? qrErrorState.message : null,
    pairingMode,
    phoneNumber,
    pairingCode,
    requestingPairing,
    pairingError,
    setPhoneNumber,
    selectPairingTab,
    handleChangeNumber,
    handleGeneratePairingCode,
    handleShowQR,
    handleCloseQRModal,
    applyQrPush,
    dismissQrForSession,
  };
}
