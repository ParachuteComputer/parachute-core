// Capture's long recordings (docs/design/RECORDER.md; Parachute's own Recorder until T-582, folded in here). While one
// records: the time, the shape of what it hears, Pause and Stop. The app keeps it on this device as it is heard
// (voice.start), in parts, so its length is only the storage, and one that was cut off is still here (Recovered). On an
// Android phone it goes on with the screen off; in a browser the page has to stay in front, and it says so.
// Stop opens the recording: name it and send it to this vault. Sending makes a note in Recordings/ (typed `recording`,
// the type Capture's record names in `opens`, so Vault lists them as a table) and the app carries the sound onto it part
// by part (vault.attachRecording); the hub writes each part's words into the note, and once stopped the note keeps it as
// one file. A send cut off goes on from where it stopped. Each recording stays on this device until it is removed.
// A recording's note handed to Capture (open-with offers it to a copy of Capture through `opens`; Parachute's own are
// not open-with's to offer, so there it opens in Vault) shows here: its words, and the sound when this device has it.
import { useEffect, useRef, useState } from "react";
import { Button, Drawer, Field, link, List, Loading, Note, Problem, toast, vault, voice, when, type Attachment, type Queued, type VaultInfo } from "parachute";

/** Whether this vault transcribes, as the app says it (`vault.vaultInfo().transcription`): `ask` is whether to ask for
 *  words with a recording, `notice` the line to show before recording when it can't. An app that doesn't say: ask. */
export type TranscriptionInfo = { ask: boolean; notice: string | null };
export const DEFAULT_TX: TranscriptionInfo = { ask: true, notice: null };
export function readTranscription(info: VaultInfo | null | undefined): TranscriptionInfo {
  const t = info?.transcription;
  return {
    ask: typeof t?.ask_transcribe === "boolean" ? t.ask_transcribe : true,
    notice: typeof t?.notice === "string" && t.notice ? t.notice : null,
  };
}

/** "Transcribing 4 of 9…" while the hub writes a sound's words (the shell reads its `transcribe_progress`), else null. */
const transcribing = (a: Attachment) => a.transcribeProgress && (!a.transcribeStatus || a.transcribeStatus === "pending" || a.transcribeStatus === "transcribing")
  ? `Transcribing ${a.transcribeProgress.done} of ${a.transcribeProgress.of}…`
  : a.transcribeStatus === "transcribing" ? "Transcribing…" : null;

export type Kept = { id: string; name: string; started: number; seconds: number; parts: number; bytes: number; type: string; state: "recording" | "paused" | "done";
  stopped?: "storage" | "mic" | "recovered"; gaps?: { at: number; why: string }[]; sent?: { note: string; parts: number; done: boolean; transcribe: boolean; diarize?: boolean | "auto"; elsewhere?: true } };
type Live = { id: string; name: string; state: "recording" | "paused"; held: string; seconds: number; levels: number[]; background: boolean };
type Sending = Record<string, { sent: number; parts: number }>;

export const FOLDER = "Recordings/";
/** The type a recording's note has: the one Capture's record opens there (capture.json `opens`). */
export const RECORDING = "recording";
const BARS = 64;
/** 4:07, 1:02:45 */
export const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s)), two = (n: number) => String(n).padStart(2, "0");
  return t >= 3600 ? `${Math.floor(t / 3600)}:${two(Math.floor((t % 3600) / 60))}:${two(t % 60)}` : `${Math.floor(t / 60)}:${two(t % 60)}`;
};
/** "12 min", "1 h 30 min", "45 s" */
export const long = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
export const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
export const titleOf = (r: { name: string; started: number }) => r.name || `Recording ${when.stamp(new Date(r.started))}`;
/** Where a recording's note goes: Recordings/2026/12-01/14-05 <its name> */
export const recordingPath = (r: { name: string; started: number }) => {
  const words = r.name.replace(/[#*_`>\[\]\\/:?"<>|^]/g, " ").split(/\s+/).filter(Boolean).join(" ").slice(0, 80).trim();
  return `${FOLDER}${when.path(new Date(r.started))}${words ? ` ${words}` : ""}`;
};
/** What a row says under a recording's name. */
export const stateOf = (r: Kept, sending?: { sent: number; parts: number } | null, queued?: Queued | null) => {
  if (r.state !== "done") return "Recording now";
  if (sending) return `Sending part ${Math.min(sending.parts, sending.sent + 1)} of ${sending.parts}`;
  if (queued && queued.state !== "done") {
    if (queued.state === "sending") return "Sending…";
    if (queued.state === "needs-sign-in") return "Waiting for sign-in";
    if (queued.state === "rejected") return queued.last || "Couldn't be sent";
    return "Waiting to send";
  }
  // (one list in every vault Capture works in: a recording sent from another is that vault's to open or finish)
  if (r.sent?.elsewhere) return r.sent.done ? "In another vault" : "Sent in part to another vault: open Capture there to send the rest";
  if (r.sent?.done) return "In your vault";
  if (r.sent) return `Sent ${r.sent.parts} of ${r.parts} parts`;
  if (r.stopped === "recovered") return "Recovered: it was cut off while recording";
  if (r.stopped === "storage") return "Stopped: the storage was full";
  if (r.stopped === "mic") return "Stopped: the microphone went";
  return "On this device";
};
/** attachRecording's word for a note a send began on that isn't in the vault any more. */
const gone = (e: any) => /^gone:/.test(String(e?.message ?? ""));
const clash = (e: any) => e?.status === 409 || /conflict|elsewhere/i.test(String(e?.message ?? e));
const isOffline = (e: any) => (typeof navigator !== "undefined" && navigator.onLine === false)
  || (typeof e?.status === "number" && [0, 502, 503, 504].includes(e.status))
  || /\b50[234]\b|failed to fetch|networkerror|network error|offline|timed? ?out|unreachable|load failed|couldn't be read/i.test(String(e?.message ?? e));

export const RECORDING_CSS = `
.rec-now { display: grid; justify-items: center; gap: var(--s3); padding: var(--s4) 0 var(--s3); }
.rec-time { font: 600 var(--fs-display) var(--display); font-variant-numeric: tabular-nums; }
.rec-shape { display: block; width: 100%; max-width: 420px; height: 56px; fill: var(--accent); }
.rec-shape.rec-still { fill: var(--muted); }
.rec-actions { display: flex; gap: var(--s3); flex-wrap: wrap; justify-content: center; }
.rec-line { margin: 0; color: var(--muted); font-size: var(--fs-small); text-align: center; max-width: 34em; }
.rec-open { display: grid; gap: var(--s3); }
.rec-open audio { width: 100%; }
.rec-facts { margin: 0; color: var(--muted); font-size: var(--fs-small); }
`;

/** The long recorder: what this device keeps, the one going now, and what to do with each. `has` is false in an app
 *  older than the long recorder (before 12-01): Capture then has only its quick voice note. */
export function useRecorder(queued: readonly Queued[] = [], tx: TranscriptionInfo = DEFAULT_TX, diarize?: boolean | "auto") {
  const has = typeof voice?.start === "function" && typeof vault.attachRecording === "function";
  const [recs, setRecs] = useState<Kept[] | null>(has ? null : []);
  const [failed, setFailed] = useState<unknown>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [levels, setLevels] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [sending, setSending] = useState<Sending>({});
  // unsent outbox attach items by recording id (for Waiting status and delete guard, §3.6)
  const queuedByRec: Record<string, Queued> = {};
  for (const q of queued) if (q.state !== "done" && q.kind === "attach" && q.recording) queuedByRec[q.recording] = q;

  const load = async () => { if (!has) return; setRecs(await voice.recordings!()); setFailed(null); };
  const start = async () => {
    if (!has) return;
    try { const now = await voice.now!(); setLive(now); setLevels(now ? now.levels.slice(-BARS) : []); await load(); } catch (e) { setFailed(e); }
  };
  // its own recording as it goes: the time and the shape; when it ends (Stop here, on the app's line, or in the phone's
  // notification) the list is read again
  useEffect(() => (has ? voice.onLive!((l: Live | null) => {
    setLive(l);
    if (l) setLevels((was) => [...was, ...l.levels].slice(-BARS)); else { setLevels([]); void load().catch(() => {}); }
  }) : undefined), [has]);

  // the speakers hint of the mode a long recording was made in (this sitting; after a reload, the mode picked now)
  const speakersOf = useRef(new Map<string, boolean | "auto" | undefined>());
  const hintFor = (r: Kept) => (r.sent && !r.sent.elsewhere ? r.sent.diarize : speakersOf.current.has(r.id) ? speakersOf.current.get(r.id) : diarize);
  const record = async () => {
    setBusy(true);
    const at = diarize;
    try { const l = await voice.start!({}); if (l?.id) speakersOf.current.set(l.id, at); setLive(l); setLevels([]); } catch (e: any) { toast(`Not recording: ${e?.message ?? e}`, { error: true }); }
    setBusy(false);
  };
  const pause = async () => { try { setLive(await (live?.state === "paused" ? voice.resume!() : voice.pause!())); } catch (e: any) { toast(String(e?.message ?? e), { error: true }); } };
  const stop = async () => {
    setBusy(true);
    try {
      const kept: Kept | null = await voice.stop!();
      setLive(null); setLevels([]);
      await load();
      // Stop opens it: name it and send it, or leave it here
      if (kept) setOpenId(kept.id); else toast("Nothing was recorded.");
    } catch (e: any) { toast(`It couldn't be stopped: ${e?.message ?? e}`, { error: true }); }
    setBusy(false);
  };
  const rename = async (r: Kept, to: string) => {
    if (to.trim() === r.name) return;
    try { await voice.rename!(r.id, to.trim()); await load(); } catch (e: any) { toast(`Not renamed: ${e?.message ?? e}`, { error: true }); }
  };
  const notePayload = (r: Kept, named: string) => {
    const rec = { ...r, name: named };
    return {
      rec,
      path: recordingPath(rec),
      made: {
        body: `# ${titleOf(rec)}\n\n${long(r.seconds)}, recorded ${when.full(new Date(r.started))}.`,
        types: [RECORDING],
        fields: { source: "voice", seconds: Math.round(r.seconds), recorded_at: new Date(r.started).toJSON() },
      },
    };
  };
  // a new note for it, named by when it was recorded
  const newNote = async (r: Kept, named: string): Promise<{ id: string }> => {
    const { path: basePath, made } = notePayload(r, named);
    for (const path of [basePath, `${basePath} ${when.stamp(new Date())}`]) {
      try { return await vault.createRecord({ path, ...made }); } catch (e) { if (!clash(e)) throw e; }
    }
    throw new Error("a note of that name is there already");
  };
  const canQueueRecording = () => typeof vault.queue === "function" && typeof vault.queueAttachRecording === "function";
  const queueSend = async (r: Kept, named: string, existingNoteId?: string) => {
    let noteId = existingNoteId ?? r.sent?.note;
    let after: string[] | undefined;
    if (!noteId) {
      const { path, made } = notePayload(r, named);
      const q = await vault.queue!({ path, ...made }, { madeAt: new Date(r.started).toISOString() });
      noteId = q.id;
      after = [q.queuedId ?? q.id];
    }
    const wantDiarize = hintFor(r);
    await vault.queueAttachRecording!(noteId, r.id, { transcribe: r.sent ? r.sent.transcribe : tx.ask, ...(wantDiarize !== undefined ? { diarize: wantDiarize } : {}), ...(after ? { after } : {}) });
    toast("Kept on this device. It goes to your vault when it can be reached.");
  };
  const send = async (r: Kept, name: string) => {
    const named = name.trim();
    if (queuedByRec[r.id]) return;
    setSending((s) => ({ ...s, [r.id]: { sent: r.sent?.parts ?? 0, parts: r.parts } }));
    let madeNoteId: string | undefined;
    try {
      if (named !== r.name) await voice.rename!(r.id, named);
      if (typeof navigator !== "undefined" && navigator.onLine === false && canQueueRecording()) {
        await queueSend(r, named);
      } else {
        // a send that began goes on as it began: its parts' places in the note wait for words only if they were asked
        const ask = r.sent ? r.sent.transcribe : tx.ask;
        const wantDiarize = hintFor(r);
        const onto = (note: string) => vault.attachRecording!(note, r.id, { transcribe: ask, ...(wantDiarize !== undefined ? { diarize: wantDiarize } : {}), onProgress: (p: { sent: number; parts: number }) => setSending((s) => ({ ...s, [r.id]: p })) });
        // a send that began goes on onto the same note (the vault out of reach queues automatically); a new
        // note only when that one isn't there any more
        if (!r.sent) {
          madeNoteId = (await newNote(r, named)).id;
          await onto(madeNoteId);
        } else {
          await onto(r.sent.note).catch(async (e: any) => {
            if (!gone(e)) throw e;
            madeNoteId = (await newNote(r, named)).id;
            await onto(madeNoteId);
          });
        }
        toast(ask ? "Sent to your vault. Its words follow, part by part." : "Sent to your vault.");
      }
    } catch (e: any) {
      if (isOffline(e) && canQueueRecording()) {
        try { await queueSend(r, named, madeNoteId); }
        catch (qe: any) { toast(`Not all of it was sent: ${qe?.message ?? qe}. It is kept here; Send goes on from where it stopped.`, { error: true }); }
      } else {
        toast(`Not all of it was sent: ${e?.message ?? e}. It is kept here; Send goes on from where it stopped.`, { error: true });
      }
    }
    setSending((s) => { const { [r.id]: _done, ...rest } = s; return rest; });
    await load().catch(() => {});
  };
  const remove = async (r: Kept) => {
    try { await voice.remove!(r.id); setOpenId(null); await load(); toast("Removed from this device."); } catch (e: any) { toast(`Not removed: ${e?.message ?? e}`, { error: true }); }
  };
  return { has, recs, failed, live, levels, busy, openId, setOpenId, sending, queuedByRec, tx, load, start, record, pause, stop, rename, send, remove };
}
export type Recorder = ReturnType<typeof useRecorder>;

/** The recording going now: its time, its shape, Pause and Stop, and a line on what keeps it going. */
export function LiveRecording({ r }: { r: Recorder }) {
  const { live, levels, busy } = r;
  if (!live) return null;
  const paused = live.state === "paused";
  const waiting = !!live.held && !paused;
  return <section className="rec-now" aria-label="Recording">
    <div className="rec-time" role="timer" aria-label={paused ? "Paused at" : "Recording time"}>{clock(live.seconds)}</div>
    <svg className={paused || waiting ? "rec-shape rec-still" : "rec-shape"} viewBox={`0 0 ${BARS * 4} 56`} preserveAspectRatio="none" aria-hidden="true">
      {levels.map((l, i) => { const h = Math.max(2, l * 56); return <rect key={i} x={(BARS - levels.length + i) * 4} y={(56 - h) / 2} width="2.5" height={h} rx="1.25" />; })}
    </svg>
    <div className="rec-actions">
      <Button onClick={() => void r.pause()} disabled={busy}>{paused ? "Resume" : "Pause"}</Button>
      <Button kind="primary" onClick={() => void r.stop()} busy={busy}>Stop</Button>
    </div>
    <p className="rec-line">{paused ? "Paused. Resume goes on in the same recording."
      : waiting ? (live.held === "call" ? "A call has the microphone. It goes on by itself when the call ends." : "Waiting for the microphone. It goes on by itself when it is back.")
      : live.background ? "It keeps recording with the screen off or in another app. It is kept on this phone as it goes."
      : "Keep Parachute in front while it records: here it stops hearing in the background. It is kept on this device as it goes."}</p>
  </section>;
}

/** One recording played through, part after part, from this device. */
function Player({ rec }: { rec: Kept }) {
  const [n, setN] = useState(0);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const going = useRef(false);
  useEffect(() => {
    let on = true, made: string | null = null;
    setUrl(null); setFailed(false);
    voice.part!(rec.id, n).then((p: { bytes: ArrayBuffer; type: string }) => { if (!on) return; made = URL.createObjectURL(new Blob([p.bytes], { type: p.type })); setUrl(made); }, () => { if (on) setFailed(true); });
    return () => { on = false; if (made) URL.revokeObjectURL(made); };
  }, [rec.id, n]);
  if (failed) return <p className="rec-facts">This part can't be read from this device.</p>;
  return <>
    {url ? <audio controls src={url} autoPlay={going.current} aria-label={`Play ${titleOf(rec)}`}
      onPlay={() => { going.current = true; }} onPause={(e) => { if (!e.currentTarget.ended) going.current = false; }}
      onEnded={() => { if (n + 1 < rec.parts) setN(n + 1); else { going.current = false; setN(0); } }} /> : <Loading />}
    {rec.parts > 1 && <p className="rec-facts">Part {n + 1} of {rec.parts}{n > 0 && <> · <Button kind="quiet" small onClick={() => setN(0)}>From the start</Button></>}</p>}
  </>;
}

/** The recordings this device keeps (but the one going), each a tap from its drawer: play, name, send, remove. */
export function RecordingList({ r }: { r: Recorder }) {
  const { recs, failed, live, sending, queuedByRec, openId } = r;
  const [name, setName] = useState("");
  const [sure, setSure] = useState(false);
  const opened = recs?.find((x) => x.id === openId) ?? null;
  const openedQueued = opened ? queuedByRec[opened.id] ?? null : null;
  // a drawer opened (a tap, or Stop) starts with its name and no "are you sure"
  useEffect(() => { setName(opened?.name ?? ""); setSure(false); }, [openId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!r.has) return null;
  if (failed) return <Problem error={failed} onRetry={() => void r.start()}>Couldn't read the recordings on this device</Problem>;
  const shown = (recs ?? []).filter((x) => x.id !== live?.id);
  return <>
    {shown.length > 0 && <List label="Recordings on this device" rows={shown.map((x) => ({
      key: x.id, title: titleOf(x), aside: when.short(new Date(x.started)), onPress: () => r.setOpenId(x.id),
      meta: `${long(x.seconds)} · ${size(x.bytes)}`, under: x.sent?.done && !x.sent.elsewhere && !sending[x.id] && !queuedByRec[x.id] ? undefined : stateOf(x, sending[x.id], queuedByRec[x.id]), badge: x.sent?.done ? "sent" : undefined,
    }))} />}
    <Drawer open={!!opened} onClose={() => r.setOpenId(null)} title={opened ? titleOf(opened) : ""}>
      {opened && <div className="rec-open">
        <p className="rec-facts">{long(opened.seconds)} · {size(opened.bytes)} · {when.full(new Date(opened.started))}<br />{stateOf(opened, sending[opened.id], openedQueued)}{opened.gaps?.length ? ` · ${opened.gaps.length === 1 ? "one stretch without the microphone was left out" : `${opened.gaps.length} stretches without the microphone were left out`}` : ""}</p>
        <Player rec={opened} />
        <Field label="Name" placeholder="What is it?" value={name} onChange={setName} action="Rename" onAction={(t: string) => void r.rename(opened, t)} clearOnAction={false} />
        {openedQueued && <p className="rec-facts">Kept on this device. It goes to your vault when it can be reached.</p>}
        {!opened.sent?.done && !openedQueued && r.tx.notice && <p className="rec-facts">{r.tx.notice}</p>}
        {sure && openedQueued && <p className="rec-facts">This recording is still waiting to be sent to your vault. Removing it cancels sending it.</p>}
        {opened.state === "done" && <div className="rec-actions">
          {opened.sent?.elsewhere || openedQueued ? null : opened.sent?.done
            ? <Button kind="primary" onClick={() => void link.open(opened.sent!.note)}>Open its note</Button>
            : <Button kind="primary" busy={!!sending[opened.id]} onClick={() => void r.send(opened, name)}>{opened.sent ? "Send the rest" : "Send to your vault"}</Button>}
          <Button kind="quiet" disabled={!!sending[opened.id]} onClick={() => { if (!sure) setSure(true); else void r.remove(opened); }}>{sure ? (openedQueued ? "Waiting to send. Remove anyway?" : opened.sent?.done ? "Remove it from this device?" : opened.sent ? "The rest isn't sent. Remove it?" : "It isn't in your vault. Remove it?") : "Remove"}</Button>
          {sure && <Button kind="quiet" onClick={() => setSure(false)}>Keep it</Button>}
        </div>}
      </div>}
    </Drawer>
  </>;
}

/** A recording's note handed to Capture (`opens`: a `recording` in Recordings/): its words as the hub wrote them, and
 *  its sound when this device still has the recording. */
export function OpenedRecording({ id, r, close }: { id: string; r: Recorder; close: () => void }) {
  const [rec, setRec] = useState<{ id: string; path: string; body?: string } | null | undefined>(undefined);
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [failed, setFailed] = useState<unknown>(null);
  useEffect(() => {
    let on = true;
    setRec(undefined); setAtts([]); setFailed(null);
    vault.getRecord(id).then((x: { id: string; path: string; body?: string } | null) => { if (on) setRec(x); }, (e: unknown) => { if (on) setFailed(e); });
    if (typeof vault.attachments === "function") vault.attachments(id).then((list: Attachment[]) => { if (on && Array.isArray(list)) setAtts(list); }, () => {});
    return () => { on = false; };
  }, [id]);
  // how far its words have got, as the vault says when it opens (a long one the hub transcribes in windows)
  const audioProgress = atts.filter((a) => a.kind === "audio").map(transcribing).find((x): x is string => !!x) ?? null;
  const kept = r.recs?.find((x) => x.sent?.note === id && !x.sent.elsewhere) ?? null;
  const title = rec ? rec.path.slice(rec.path.lastIndexOf("/") + 1) : "Recording";
  return <Drawer open onClose={close} title={title}>
    <div className="rec-open">
      {failed ? <Problem error={failed}>Couldn't read the recording's note</Problem>
        : rec === undefined ? <Loading />
        : rec === null ? <p className="rec-facts">This recording's note isn't in this vault any more.</p>
        : <>
          {kept && <Player rec={kept} />}
          {audioProgress && <p className="rec-facts">{audioProgress}</p>}
          <Note id={rec.id} path={rec.path} body={rec.body ?? ""} />
        </>}
      {kept && !kept.sent?.done && <Button kind="primary" onClick={() => { close(); r.setOpenId(kept.id); }}>Send the rest</Button>}
    </div>
  </Drawer>;
}
