import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import { useLocation, useParams } from "wouter";
import { nextPart, SHOWS } from "@shared/stream";
import type { ShowSlug, StreamData, StreamGenre, StreamRow } from "@shared/stream";
import { Available, BookCard, DISPLAY, Intro, INTRO_MS, Prices, Shipping } from "@/components/StreamTv";
import type { TvColor } from "@/components/StreamTv";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// The stream display: pick a show, and its genres, authors and titles scroll by
// themselves. Made to be filmed from a tablet or added to streaming software, so the
// words are as big as the screen allows and the settings stay out of sight until a tap.
// Each show has its own address (/#/live/history).

const COLORS: TvColor[] = [
  { deep: "#0a1f5c", bright: "#2f63e6" },
  { deep: "#6b0b22", bright: "#d1284c" },
  { deep: "#04434b", bright: "#119aa0" },
  { deep: "#36125f", bright: "#8340d6" },
  { deep: "#0a4226", bright: "#1b9457" },
  { deep: "#70270a", bright: "#dd6420" },
];
const SPEEDS = { Slow: 0.03, Normal: 0.045, Fast: 0.07 }; // screen heights a second
type Speed = keyof typeof SPEEDS;
// Rows before the next genre: about two minutes at normal speed, either way up.
const WIDE_TURN = 12;
const TALL_TURN = 18;
const REST = 3500; // ms to read the first and last screens

// Only genres someone ticked or unticked are saved, so a new one in the sheet shows up by itself.
interface Promo { text: string; on: boolean }
interface Saved { speed: Speed; picks: Partial<Record<ShowSlug, Record<string, boolean>>>; promos: Promo[] }
const PROMOS: Promo[] = [{ text: "$2 per book", on: false }, { text: "$8 for 5 books", on: false }];
const SAVED_KEY = "lmb_stream_shows";
function readSaved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "{}");
    return { speed: s.speed in SPEEDS ? s.speed : "Normal", picks: s.picks ?? {}, promos: Array.isArray(s.promos) ? s.promos : PROMOS };
  } catch {
    return { speed: "Normal", picks: {}, promos: PROMOS };
  }
}
const inShow = (g: StreamGenre, show: ShowSlug, saved: Saved) => saved.picks[show]?.[g.name] ?? (show === "all" || g.shows.includes(show));

// Keeps the tablet from going dark mid-show, where the browser allows it.
function useAwake() {
  useEffect(() => {
    let lock: WakeLockSentinel | undefined;
    let gone = false;
    const ask = async () => {
      if (document.visibilityState !== "visible") return;
      const got = await navigator.wakeLock?.request("screen").catch(() => undefined);
      if (gone) void got?.release();
      else lock = got;
    };
    void ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", ask);
      void lock?.release();
    };
  }, []);
}

// The countdown. Its end time is saved, so a reload doesn't restart it.
const MINUTES = 30;
const TIMER_KEY = "lmb_stream_timer";
function timerEnd(fresh: boolean): number {
  const full = Date.now() + MINUTES * 60_000;
  try {
    const saved = Number(localStorage.getItem(TIMER_KEY));
    if (!fresh && saved > Date.now() && saved <= full) return saved;
    localStorage.setItem(TIMER_KEY, String(full));
  } catch { /* private window: it lasts until the page closes */ }
  return full;
}

function Timer({ end, onReset }: { end: number; onReset: () => void }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, []);
  const left = Math.min(MINUTES * 60, Math.max(0, Math.ceil((end - Date.now()) / 1000)));
  return (
    <button
      type="button"
      aria-label="Reset the timer"
      onClick={(e) => {
        e.stopPropagation(); // the rest of the screen opens the settings
        onReset();
      }}
      className={`flex min-h-11 shrink-0 flex-col justify-center rounded-[0.5em] px-[0.9em] py-[0.35em] text-left text-white landscape:rounded-none landscape:px-[1.5em] landscape:py-[0.7em] ${left === 0 ? "animate-pulse bg-[#e11d2e]" : left < 5 * 60 ? "bg-[#e11d2e]" : "bg-[#14161c]"}`}
    >
      <span className="text-[0.8em] font-bold uppercase tracking-[0.15em] text-[#ffc93c] landscape:text-[1em]">Time left</span>
      <span className={`${DISPLAY} text-[2.5em] font-extrabold leading-none tabular-nums landscape:text-[4.2em]`}>{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</span>
    </button>
  );
}

interface Turn { n: number; genre: string; color: TvColor; rows: StreamRow[] }

// Moves the list by hand, and answers with how much of the move was past its top or bottom.
type Mover = (px: number) => number;
// "auto" opens with the title screen. By hand, the list opens at the edge it was entered from.
type Entry = "auto" | "top" | "bottom";

interface AuthorsProps { turn: Turn; entry: Entry; speed: number; paused: boolean; mover: MutableRefObject<Mover | null>; onDone: () => void }

function Authors({ turn, entry, speed, paused, mover, onDone }: AuthorsProps) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const moving = useRef<Animation>();
  const at = useRef<number | null>(entry === "auto" ? null : entry === "top" ? 0 : Infinity); // px down the list; null until it first moves
  const done = useRef(onDone);
  done.current = onDone;
  const stopped = useRef(paused);
  stopped.current = paused;

  useLayoutEffect(() => {
    let [far, first, travel] = [0, 0, 0];
    const place = (px: number) => {
      at.current = px;
      moving.current!.currentTime = first + (far > 0 ? (Math.min(px, far) / far) * travel : 0);
    };
    const look = () => {
      const t = Number(moving.current?.currentTime ?? 0);
      if (far > 0 && t > first) at.current = Math.min(1, (t - first) / travel) * far;
    };
    const start = () => {
      look();
      moving.current?.cancel();
      const [box, ul] = [frame.current!, list.current!];
      far = Math.max(0, ul.offsetHeight - box.clientHeight);
      travel = (far / (window.innerHeight * speed)) * 1000;
      const rest = far > 0 ? REST : REST + turn.rows.length * 700; // it all fits, so give time to read it
      first = rest + INTRO_MS; // the title screen covers the list at the start
      const total = first + travel + rest;
      const to = `translateY(${-far}px)`;
      const a = ul.animate(
        [{ transform: "translateY(0)" }, { transform: "translateY(0)", offset: first / total }, { transform: to, offset: 1 - rest / total }, { transform: to }],
        { duration: total, fill: "forwards" },
      );
      a.onfinish = () => done.current();
      if (stopped.current) a.pause();
      moving.current = a;
      if (at.current !== null) place(at.current);
    };
    // Also runs once at the start, and again when the tablet is turned or the font arrives.
    start();
    const sizes = new ResizeObserver(start);
    sizes.observe(frame.current!);
    sizes.observe(list.current!);
    mover.current = (px) => {
      look();
      const want = Math.min(at.current ?? 0, far) + px;
      const got = Math.max(0, Math.min(far, want));
      place(got);
      return want - got;
    };
    return () => {
      look();
      sizes.disconnect();
      moving.current?.cancel();
      moving.current = undefined;
      mover.current = null;
    };
  }, [turn, speed]);

  useEffect(() => {
    if (paused) moving.current?.pause();
    else if (moving.current?.playState === "paused") moving.current.play();
  }, [paused]);

  return (
    <div ref={frame} className="min-h-0 flex-1 overflow-hidden px-[1em] landscape:px-[1.6em]">
      <ul ref={list} className="pt-[1em]">
        {turn.rows.map((r, i) => <BookCard key={i} row={r} flip={i % 2 === 1} color={turn.color} />)}
      </ul>
    </div>
  );
}

// The prices on screen. Any number can be on, and new ones stay in the list for next time.
function PromoPicker({ saved, save, dark }: { saved: Saved; save: (s: Saved) => void; dark?: boolean }) {
  const [text, setText] = useState("");
  const set = (promos: Promo[]) => save({ ...saved, promos });
  const add = () => {
    const t = text.trim();
    if (!t) return;
    set([...saved.promos.filter((p) => p.text.toLowerCase() !== t.toLowerCase()), { text: t, on: true }]);
    setText("");
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Prices to show">
        {saved.promos.map((p) => (
          <span key={p.text} className={`inline-flex items-center rounded-full border-2 ${p.on ? "border-[#ffd873] bg-[#ffd873] text-black" : dark ? "border-white/40" : "border-input"}`}>
            <button type="button" aria-pressed={p.on} className="min-h-11 py-1 pl-5 pr-2 text-lg font-bold" onClick={() => set(saved.promos.map((x) => (x === p ? { ...p, on: !p.on } : x)))}>
              {p.on ? "✓ " : ""}{p.text}
            </button>
            <button type="button" aria-label={`Remove ${p.text}`} className="min-h-11 min-w-11 pr-2 text-xl opacity-60 hover:opacity-100" onClick={() => set(saved.promos.filter((x) => x !== p))}>×</button>
          </span>
        ))}
      </div>
      <form className="flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input
          aria-label="Add a price or promo"
          placeholder="Add another, like $5 for 3 books"
          maxLength={32}
          autoComplete="off"
          className={`min-h-11 min-w-0 flex-1 rounded-lg border-2 bg-transparent px-3 text-base ${dark ? "border-white/40 placeholder:text-white/60" : "border-input"}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className={`min-h-11 rounded-lg border-2 px-5 font-bold ${dark ? "border-white/40" : "border-input"}`}>Add</button>
      </form>
    </div>
  );
}

function ShowPicker({ genres, saved, save, onPick }: { genres: StreamGenre[] | undefined; saved: Saved; save: (s: Saved) => void; onPick: (show: ShowSlug) => void }) {
  return (
    <main className="flex min-h-[100dvh] flex-col justify-center gap-6 px-4 py-8 text-white sm:px-10" style={{ background: `linear-gradient(160deg, ${COLORS[0].bright}, ${COLORS[0].deep} 60%)` }}>
      <section className="space-y-3">
        <h1 className="font-serif text-3xl font-bold sm:text-4xl">What's the price today?</h1>
        <PromoPicker saved={saved} save={save} dark />
      </section>
      <h2 className="font-serif text-3xl font-bold sm:text-4xl">Which show are you starting?</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {SHOWS.map((s, i) => (
          <button
            key={s.slug}
            type="button"
            className={`min-h-20 rounded-xl border-2 border-white/30 px-6 py-4 text-left text-2xl font-bold hover:border-white focus-visible:border-white sm:min-h-24 sm:text-3xl ${s.slug === "all" ? "sm:col-span-2" : ""}`}
            style={{ background: `linear-gradient(135deg, ${COLORS[(i + 1) % COLORS.length].bright}, ${COLORS[(i + 1) % COLORS.length].deep})` }}
            onClick={() => onPick(s.slug)}
          >
            {s.name}
            {genres && !genres.some((g) => inShow(g, s.slug, saved)) && <span className="mt-1 block text-base font-medium text-[#ffe3a0]">Nothing in your inventory yet</span>}
          </button>
        ))}
      </div>
    </main>
  );
}

export default function Live() {
  const params = useParams<{ show?: string }>();
  const [, go] = useLocation();
  const show = SHOWS.find((s) => s.slug === params.show);
  const [saved, setSaved] = useState(readSaved);
  const { data, isError } = useQuery<StreamData>({ queryKey: ["/api/stream"], refetchInterval: 60_000, refetchIntervalInBackground: true, retry: true, retryDelay: 5000 });
  const save = (s: Saved) => {
    setSaved(s);
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(s));
    } catch { /* private window: it lasts until the page closes */ }
  };
  if (!show) return <ShowPicker genres={data?.genres} saved={saved} save={save} onPick={(slug) => { timerEnd(true); go(`/live/${slug}`); }} />;
  // Keyed, so each show starts from its own beginning.
  return <Display key={show.slug} show={show} data={data} isError={isError} saved={saved} save={save} go={go} />;
}

interface DisplayProps { show: (typeof SHOWS)[number]; data: StreamData | undefined; isError: boolean; saved: Saved; save: (s: Saved) => void; go: (to: string) => void }
const HOLD_MS = 30_000; // after a scroll by hand, how long before it moves by itself again
const GLIDE_MS = 325; // how fast a flick slows down

// Swipe, drag, mouse wheel and arrow keys. Going past the top or bottom calls onEdge, which
// answers whether there was another category to go to.
function useHand(off: boolean, onEdge: (way: -1 | 1) => boolean) {
  const [held, setHeld] = useState(false);
  const mover = useRef<Mover | null>(null);
  const hand = useRef({ timer: 0, frame: 0, past: 0, y: null as number | null, time: 0, speed: 0, dragged: false }).current;
  const edge = useRef(onEdge);
  edge.current = onEdge;

  const release = () => {
    clearTimeout(hand.timer);
    cancelAnimationFrame(hand.frame);
    setHeld(false);
  };
  const push = (px: number) => {
    clearTimeout(hand.timer);
    hand.timer = window.setTimeout(release, HOLD_MS);
    setHeld(true);
    if (!mover.current) return; // the next category is on its way in
    const extra = mover.current(px);
    hand.past = extra === 0 ? 0 : hand.past + extra;
    if (Math.abs(hand.past) < 60) return;
    const way = hand.past < 0 ? -1 : 1;
    hand.past = 0;
    if (edge.current(way)) mover.current = null;
  };
  const glide = (speed: number) => {
    cancelAnimationFrame(hand.frame);
    let last = performance.now();
    const step = (now: number) => {
      const ms = Math.max(0, now - last);
      last = now;
      push(speed * ms);
      speed *= Math.exp(-ms / GLIDE_MS);
      if (Math.abs(speed) > 0.02) hand.frame = requestAnimationFrame(step);
    };
    hand.frame = requestAnimationFrame(step);
  };

  useEffect(() => {
    if (off) return;
    const key = (e: KeyboardEvent) => {
      const screens = ({ ArrowUp: -0.35, ArrowDown: 0.35, PageUp: -0.8, PageDown: 0.8 } as Record<string, number>)[e.key];
      if (!screens) return;
      e.preventDefault();
      glide((screens * window.innerHeight) / GLIDE_MS);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [off]);
  useEffect(() => () => {
    clearTimeout(hand.timer);
    cancelAnimationFrame(hand.frame);
  }, []);

  const drop = () => {
    if (hand.y !== null && hand.dragged && performance.now() - hand.time < 80) glide(hand.speed);
    hand.y = null;
  };
  const events = {
    onPointerDown: (e: ReactPointerEvent) => {
      if (!e.isPrimary || e.button !== 0) return;
      cancelAnimationFrame(hand.frame);
      Object.assign(hand, { y: e.clientY, time: performance.now(), speed: 0, dragged: false });
    },
    onPointerMove: (e: ReactPointerEvent) => {
      if (hand.y === null || !e.isPrimary) return;
      const px = hand.y - e.clientY;
      if (!hand.dragged) {
        if (Math.abs(px) < 8) return; // still a tap
        hand.dragged = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      const now = performance.now();
      hand.speed = hand.speed * 0.6 + (px / Math.max(1, now - hand.time)) * 0.4;
      hand.y = e.clientY;
      hand.time = now;
      push(px);
    },
    onPointerUp: drop,
    onPointerCancel: drop,
    onWheel: (e: ReactWheelEvent) => {
      cancelAnimationFrame(hand.frame);
      if (e.deltaY !== 0) push(e.deltaMode === 0 ? e.deltaY : e.deltaY * 30);
    },
    // Letting go after a drag isn't a tap, so it doesn't open the settings.
    onClickCapture: (e: ReactMouseEvent) => {
      if (hand.dragged) e.stopPropagation();
      hand.dragged = false;
    },
    onDragStart: (e: ReactDragEvent) => e.preventDefault(),
  };
  return { held, release, mover, events };
}

const KEEP = 8; // categories to scroll back through

function Display({ show, data, isError, saved, save, go }: DisplayProps) {
  useAwake();
  const [{ turns, at, entry }, setView] = useState<{ turns: Turn[]; at: number; entry: Entry }>({ turns: [], at: 0, entry: "auto" });
  const turn: Turn | null = turns[at] ?? null;
  const [settings, setSettings] = useState(false);
  const [end, setEnd] = useState(() => timerEnd(false));
  const [hint, setHint] = useState(true);
  const places = useRef(new Map<string, number>()); // how far down each genre's list it has got

  const promos = saved.promos.filter((p) => p.on);
  const all = data?.genres ?? [];
  const on = all.filter((g) => inShow(g, show.slug, saved));

  // A sale shows up when its genre next comes round, so names never jump while being read.
  const advance = (entry: Entry = "auto") => {
    if (on.length === 0) return setView({ turns: [], at: 0, entry });
    // After scrolling back, go through the same ones again before anything new.
    const later = turns.findIndex((t, i) => i > at && on.some((g) => g.name === t.genre));
    if (later > 0) return setView({ turns, at: later, entry });
    const last = turns[turns.length - 1];
    const was = all.findIndex((g) => g.name === last?.genre);
    const genre = on.find((g) => all.indexOf(g) > was) ?? on[0];
    const { rows, next } = nextPart(genre.authors, places.current.get(genre.name) ?? 0, window.innerWidth > window.innerHeight ? WIDE_TURN : TALL_TURN);
    places.current.set(genre.name, next);
    const kept = [...turns, { n: (last?.n ?? 0) + 1, genre: genre.name, color: COLORS[all.indexOf(genre) % COLORS.length], rows }].slice(-KEEP);
    setView({ turns: kept, at: kept.length - 1, entry });
  };
  const back = () => {
    for (let i = at - 1; i >= 0; i--) {
      if (!on.some((g) => g.name === turns[i].genre)) continue;
      setView({ turns, at: i, entry: "bottom" });
      return true;
    }
    return false;
  };
  const { held, release, mover, events } = useHand(settings, (way) => {
    if (way < 0) return back();
    advance("top");
    return true;
  });
  const [moved, setMoved] = useState(0); // the turn someone has scrolled, which needs no title screen
  useEffect(() => {
    if (held && turn) setMoved(turn.n);
  }, [held, turn]);

  const showing = turn !== null && on.some((g) => g.name === turn.genre);
  useEffect(() => {
    if (!showing && (turn || on.length > 0)) advance();
  }, [showing, on.length]);

  useEffect(() => {
    const t = setTimeout(() => setHint(false), 6000);
    return () => clearTimeout(t);
  }, []);

  const color = turn?.color ?? COLORS[0];
  const fullScreen = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

  return (
    <>
      <main
        className="fixed inset-0 flex cursor-pointer select-none flex-col overflow-hidden text-[min(4.2vw,2.4vh)] text-white landscape:flex-row landscape:text-[min(1.7vw,2.6vh)]"
        style={{ backgroundColor: color.deep, paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}
        onClick={() => setSettings(true)}
      >
        <aside className="z-20 flex shrink-0 flex-col bg-white text-[#14161c] shadow-[0_0_2em_rgba(0,0,0,0.45)] landscape:w-[36%]">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-[0.8em] p-[0.7em] landscape:flex landscape:min-h-0 landscape:flex-1 landscape:flex-col landscape:items-stretch landscape:gap-0 landscape:p-0">
            <div className="landscape:flex"><Timer end={end} onReset={() => setEnd(timerEnd(true))} /></div>
            <div className="contents landscape:flex landscape:min-h-0 landscape:flex-1 landscape:flex-col landscape:justify-evenly landscape:px-[1.5em]">
              {turn && (
                <Available
                  key={turn.n}
                  turn={turn.n}
                  now={turn.genre}
                  color={color}
                  genres={on.map((g) => g.name)}
                  authors={on.find((g) => g.name === turn.genre)?.authors.map((a) => a.name).filter(Boolean) ?? []}
                  size={window.innerWidth < window.innerHeight ? 4 : [9, 5, 5, 4][promos.length] ?? 3}
                />
              )}
              {promos.length > 0 && <div className="col-span-2"><Prices promos={promos.map((p) => p.text)} /></div>}
            </div>
          </div>
          <Shipping thing={show.slug === "dvds" ? "DVDs" : "books"} />
        </aside>

        <section {...events} className="relative flex touch-none min-h-0 min-w-0 flex-1 flex-col overflow-hidden" style={{ background: `radial-gradient(circle at 70% 10%, ${color.bright}, ${color.deep} 80%)` }}>
          <div className="stream-sweep absolute -inset-y-1/4 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/10 to-transparent" aria-hidden />
          {turn ? (
            <div key={turn.n} className="relative flex min-h-0 flex-1 flex-col">
              <Authors turn={turn} entry={entry} speed={SPEEDS[saved.speed]} paused={held || settings} mover={mover} onDone={() => advance()} />
              {entry === "auto" && !held && moved !== turn.n && <Intro genre={turn.genre} color={turn.color} covers={Array.from(new Set(turn.rows.flatMap((r) => r.titles.map((t) => t.cover)))).slice(0, 5)} />}
            </div>
          ) : (
            <p className="m-auto max-w-[80%] text-center text-[1.6em]">
              {data ? "Nothing in the inventory for this show yet. Tap to choose another show." : isError ? "Can't reach the site. Trying again…" : "Loading…"}
            </p>
          )}
        </section>
        {held && (
          <button
            type="button"
            className="absolute bottom-3 right-3 z-30 min-h-11 rounded-full bg-black/80 px-5 text-base font-semibold"
            onClick={(e) => { e.stopPropagation(); release(); }}
          >
            Resume scrolling
          </button>
        )}
        <button
          type="button"
          className={`absolute bottom-3 right-3 z-20 min-h-11 rounded-full bg-black/70 px-4 text-sm transition-opacity duration-700 focus-visible:opacity-100 ${hint && !held ? "" : "opacity-0"}`}
        >
          Tap for settings, swipe to scroll
        </button>
      </main>

      <Dialog open={settings} onOpenChange={setSettings}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader className="text-left">
            <DialogTitle>{show.name}</DialogTitle>
            <DialogDescription>It follows your inventory. Sold items drop off by themselves. Swipe the books up or down to go back to one.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" variant="outline" onClick={() => go("/live")}>Change show</Button>
            <Button variant="outline" className="min-h-11" onClick={() => { setEnd(timerEnd(true)); setSettings(false); }}>Reset timer</Button>
            {document.fullscreenEnabled && <Button variant="outline" className="min-h-11" onClick={() => { fullScreen(); setSettings(false); }}>{document.fullscreenElement ? "Leave full screen" : "Full screen"}</Button>}
          </div>
          <div className="space-y-2">
            <p className="font-medium">Prices on screen</p>
            <PromoPicker saved={saved} save={save} />
          </div>
          <div className="space-y-2">
            <p className="font-medium" id="stream-speed">Speed</p>
            <div className="flex gap-2" role="group" aria-labelledby="stream-speed">
              {(Object.keys(SPEEDS) as Speed[]).map((s) => (
                <Button key={s} className="min-h-11" variant={saved.speed === s ? "default" : "outline"} aria-pressed={saved.speed === s} onClick={() => save({ ...saved, speed: s })}>{s}</Button>
              ))}
            </div>
          </div>
          <fieldset>
            <legend className="font-medium">Genres in this show</legend>
            {[...all].sort((a, b) => Number(b.shows.includes(show.slug)) - Number(a.shows.includes(show.slug))).map((g) => (
              <label key={g.name} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input
                  type="checkbox"
                  className="h-5 w-5"
                  checked={inShow(g, show.slug, saved)}
                  onChange={(e) => save({ ...saved, picks: { ...saved.picks, [show.slug]: { ...saved.picks[show.slug], [g.name]: e.target.checked } } })}
                />
                {g.name}
              </label>
            ))}
          </fieldset>
        </DialogContent>
      </Dialog>
    </>
  );
}
