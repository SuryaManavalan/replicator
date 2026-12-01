// Data layer for the app: the dev server's /api (sessions, capture control)
// and the files of a live session (/live/NAME/...), polled.

import { useCallback, useEffect, useRef, useState } from "react";

export interface Health { platform: string; captureBuilt: boolean; building: boolean; buildLog: string; python: boolean; swift: boolean }
export interface Target { kind: "display" | "window"; id: number; app: string; title: string; bundle?: string; size: [number, number]; thumb: string | null }
export interface AgentPresence { client?: string; last_seen?: number; last_tool?: string; cursor?: number }
export interface SessionInfo {
  name: string; title: string; status: "recording" | "ended" | "interrupted" | "starting";
  start: number; duration: number; target: { kind?: string; app?: string; title?: string };
  engine?: string; speakers?: string[]; agent: AgentPresence; control: { paused: boolean; read_only: boolean };
}
export interface Step { t: number; action: string; frame?: number; ms_total?: number }
export interface Frame { t: number; image: string; board: () => Promise<string>; action: string; ms?: number }
export interface Event { t: number; head: string; body: string }
export interface Note { t: number; epoch: number; kind: "note" | "question" | "summary"; text: string; client?: string }
export interface Message { id: string; t: number; epoch: number; text: string }

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const r = await fetch(path, {
    ...init,
    headers: init?.json !== undefined ? { "Content-Type": "application/json" } : init?.headers,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `${r.status}`);
  return data as T;
}

export const parseTime = (stamp: string) => {
  const [m, s] = stamp.slice(1).split(":");
  return Number(m) * 60 + Number(s);
};

export const parseEvents = (log: string): Event[] =>
  log.split(/\n(?=@\d)/).filter((e) => e.trim()).map((e) => {
    const [first, ...rest] = e.split("\n");
    return { t: parseTime(first.split(" ")[0]), head: first, body: rest.join("\n").trim() };
  });

const pad4 = (n: number) => String(n).padStart(4, "0");

export const clock = (s: number) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const ago = (epoch?: number) => {
  if (!epoch) return "never";
  const s = Date.now() / 1000 - epoch;
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(epoch * 1000).toLocaleDateString();
};

/** Agent presence from its last tool call. live_stream long-polls up to 55 s,
 * so a following agent is "seen" at least about once a minute. */
export function agentState(a: AgentPresence): "connected" | "dropped" | "none" {
  if (!a.last_seen) return "none";
  return Date.now() / 1000 - a.last_seen < 75 ? "connected" : "dropped";
}

function usePoll<T>(load: () => Promise<T>, ms: number, deps: unknown[]): [T | undefined, () => void] {
  const [data, setData] = useState<T>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const tick = useCallback(() => {
    loadRef.current().then((d) => setData((old) => (JSON.stringify(old) === JSON.stringify(d) ? old : d))).catch(() => {});
  }, []);
  useEffect(() => {
    setData(undefined);
    tick();
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return [data, tick];
}

export const useHealth = () => usePoll(() => api<Health>("/api/health"), 3000, []);
export const useSessions = () => usePoll(() => api<SessionInfo[]>("/api/sessions"), 2000, []);

const text = (url: string) => fetch(url).then((r) => (r.ok ? r.text() : "")).catch(() => "");
const json = <T,>(url: string, empty: T): Promise<T> =>
  fetch(url).then((r) => (r.status === 200 ? r.json() : empty)).catch(() => empty);
const jsonl = <T,>(s: string): T[] => s.split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l) as T] : []; } catch { return []; } });

export interface LiveData { frames: Frame[]; events: Event[]; notes: Note[]; messages: Message[] }

/** One session's processed frames, events, agent notes and messages to the
 * agent. Frame objects stay stable across polls (no board reloads). */
export function useLiveData(name: string): LiveData {
  const [data, setData] = useState<LiveData>({ frames: [], events: [], notes: [], messages: [] });
  const cache = useRef(new Map<number, Frame>());
  const raw = useRef("");
  useEffect(() => {
    cache.current = new Map();
    raw.current = "";
    setData({ frames: [], events: [], notes: [], messages: [] });
    let stop = false;
    const base = `/live/${encodeURIComponent(name)}`;
    const tick = async () => {
      const [steps, log, notes, control] = await Promise.all([
        json<Step[]>(`${base}/steps.json`, []),
        text(`${base}/events.log`), text(`${base}/agent-notes.jsonl`),
        json<{ inbox?: Message[] }>(`${base}/control.json`, {}),
      ]);
      if (stop) return;
      const key = `${steps.length}|${log.length}|${notes.length}|${control.inbox?.length ?? 0}`;
      if (key === raw.current) return;
      raw.current = key;
      const frames = steps.filter((s) => s.frame).map((s) => {
        const n = s.frame!;
        let f = cache.current.get(n);
        if (!f) {
          f = { t: s.t, action: s.action, ms: s.ms_total, image: `${base}/frames/${pad4(n)}.png`,
            board: () => text(`${base}/boards/${pad4(n)}.board`) };
          cache.current.set(n, f);
        }
        return f;
      });
      setData({ frames, events: parseEvents(log), notes: jsonl<Note>(notes), messages: control.inbox ?? [] });
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => { stop = true; clearInterval(id); };
  }, [name]);
  return data;
}

/** A setting kept in localStorage (layout, last-used capture options). */
export function useStored<T>(key: string, initial: T): [T, (v: T | ((old: T) => T)) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s ? { ...initial, ...JSON.parse(s) } : initial;
    } catch { return initial; }
  });
  const set = useCallback((n: T | ((old: T) => T)) => {
    setV((old) => {
      const next = typeof n === "function" ? (n as (o: T) => T)(old) : n;
      localStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  }, [key]);
  return [v, set];
}
