import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { sessionApi, type ChatMessage } from "../../services/api";
import { messagesQueryKey } from "../../hooks/useChatMessages";
import { mergeChatMessages } from "../../utils/chatMessages";

function countdown(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return seconds > 0
    ? " - " +
        [
          Math.floor(seconds / 3600),
          Math.floor(seconds / 60) % 60,
          seconds % 60,
        ]
          .slice(seconds >= 3600 ? 0 : 1)
          .map((n) => String(n).padStart(2, "0"))
          .join(":")
    : "";
}

export function ChatHistoryActions({
  session,
  chat,
  container,
  loading,
}: {
  session: string;
  chat: string;
  container: RefObject<HTMLDivElement | null>;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = messagesQueryKey(session, chat);
  const cursorKey = ["history-cursor", session, chat];
  const status = useQuery({
    queryKey: ["history-status", session, chat],
    queryFn: ({ signal }) => sessionApi.historyStatus(session, chat, signal),
    retry: false,
    refetchInterval: (q) =>
      q.state.data?.busy && !q.state.data.paused ? 5000 : false,
  });
  const [clock, tick] = useState(Date.now);
  useEffect(() => {
    tick(Date.now());
  }, [status.dataUpdatedAt]);
  const [resume, setResume] = useState(false);
  const [notice, setNotice] = useState("");
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const state = status.data;
  const now =
    (state?.serverNow ?? 0) + Math.max(0, clock - status.dataUpdatedAt);
  const lastDeadline = useRef(0);
  useEffect(() => {
    const deadline = Math.min(
      ...[state?.olderUntil, state?.refetchUntil].filter((v): v is number => !!v && v > now),
    );
    if (lastDeadline.current && now >= lastDeadline.current) void status.refetch();
    lastDeadline.current = Number.isFinite(deadline) ? deadline : 0;
  }, [now, state, status]);
  const older = countdown((state?.olderUntil ?? 0) - now);
  const refresh = countdown((state?.refetchUntil ?? 0) - now);
  useEffect(() => {
    if (!older && !refresh) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [!!older, !!refresh]);
  const {data:cursor} = useQuery<string>({queryKey:cursorKey,enabled:false,queryFn:async()=>""});
  const mutation = useMutation({
    mutationFn: (action: "older" | "refetch") =>
      sessionApi.historyAction(
        session,
        chat,
        action,
        action === "older"
          ? resume
            ? state?.resumeCursor
            : cursor
          : undefined,
      ),
    retry: false,
    onMutate: () => setNotice(""),
    onSuccess: (page, action) => {
      if (!qc.getQueryState(key)) return;
      const el = container.current;
      if (action === "older" && el) {
        const element = Array.from(
          el.querySelectorAll<HTMLElement>("[data-wa-message-id]"),
        ).find(
          (node) =>
            node.getBoundingClientRect().bottom >
            el.getBoundingClientRect().top,
        );
        if (element)
          anchor.current = {
            element,
            top: element.getBoundingClientRect().top,
          };
      }
      if (page.oldestCursor && (action === "older" || !cursor))
        qc.setQueryData(cursorKey, page.oldestCursor);
      qc.setQueryData<ChatMessage[]>(key, (old) =>
        mergeChatMessages(page.messages, old ?? []),
      );
      setNotice(
        page.outcome === "end"
          ? t("historyControls.end")
          : resume && action === "older"
            ? t("historyControls.gap")
            : "",
      );
      setResume(false);
    },
    onError: () => setNotice(t("historyControls.error")),
    onSettled: () =>
      qc.invalidateQueries({ queryKey: ["history-status", session] }),
  });
  useLayoutEffect(() => {
    const saved = anchor.current;
    const host = container.current;
    if (saved && host?.contains(saved.element)) {
      const delta = saved.element.getBoundingClientRect().top - saved.top;
      if (delta !== 0) host.scrollBy(0, delta);
    }
    anchor.current = null;
  });
  const disabled =
    loading ||
    status.isError ||
    !state ||
    state.busy ||
    state.paused ||
    mutation.isPending;
  return (
    <div className="history-controls">
      {state?.resumeCursor && cursor !== state.resumeCursor && (
        <label>
          <input
            type="checkbox"
            checked={resume}
            onChange={(e) => setResume(e.target.checked)}
          />
          {t("historyControls.resume")}
        </label>
      )}
      <button
        type="button"
        disabled={disabled || !!older || !cursor}
        onClick={() => mutation.mutate("older")}
      >
        {t("historyControls.older")} - {state?.remaining ?? "-"}/3{older}
      </button>
      <button
        type="button"
        disabled={disabled || !!refresh || !state?.ready}
        onClick={() => mutation.mutate("refetch")}
      >
        {t("historyControls.refresh")}
        {refresh}
      </button>
      <span role="status">
        {notice ||
          (status.isError || state?.paused
            ? t("historyControls.error")
            : mutation.isPending || state?.busy
              ? "..."
              : state && !state.ready
                ? t("historyControls.local")
                : "")}
      </span>
    </div>
  );
}
