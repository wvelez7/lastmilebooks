import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import { nextPart, SHOWS } from "@shared/stream";
import type { ShowSlug, StreamData, StreamGenre, StreamRow } from "@shared/stream";
import { BookCard, DISPLAY, Intro, INTRO_MS, LiveBar, Prices, Shipping } from "@/components/StreamTv";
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

function Authors({ turn, speed, paused, onDone }: { turn: Turn; speed: number; paused: boolean; onDone: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const moving = useRef<Animation>();
  const done = useRef(onDone);
  done.current = onDone;
  const stopped = useRef(paused);
  stopped.current = paused;

  useLayoutEffect(() => {
    const start = () => {
      moving.current?.cancel();
      const [box, ul] = [frame.current!, list.current!];
      const far = Math.max(0, ul.offsetHeight - box.clientHeight);
      const travel = (far / (window.innerHeight * speed)) * 1000;
      const rest = far > 0 ? REST : REST + turn.rows.length * 700; // it all fits, so give time to read it
      const first = rest + INTRO_MS; // the title screen covers the list at the start
      const total = first + travel + rest;
      const to = `translateY(${-far}px)`;
      const a = ul.animate(
        [{ transform: "translateY(0)" }, { transform: "translateY(0)", offset: first / total }, { transform: to, offset: 1 - rest / total }, { transform: to }],
        { duration: total, fill: "forwards" },
      );
      a.onfinish = () => done.current();
      if (stopped.current) a.pause();
      moving.current = a;
    };
    // Also runs once at the start, and again when the tablet is turned or the font arrives.
    const sizes = new ResizeObserver(start);
    sizes.observe(frame.current!);
    sizes.observe(list.current!);
    return () => {
      sizes.disconnect();
      moving.current?.cancel();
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
function Display({ show, data, isError, saved, save, go }: DisplayProps) {
  useAwake();
  const [turn, setTurn] = useState<Turn | null>(null);
  const [paused, setPaused] = useState(false);
  const [settings, setSettings] = useState(false);
  const [end, setEnd] = useState(() => timerEnd(false));
  const [hint, setHint] = useState(true);
  const places = useRef(new Map<string, number>()); // how far down each genre's list it has got

  const promos = saved.promos.filter((p) => p.on);
  const all = data?.genres ?? [];
  const on = all.filter((g) => inShow(g, show.slug, saved));

  // A sale shows up when its genre next comes round, so names never jump while being read.
  const advance = () => {
    if (on.length === 0) return setTurn(null);
    const was = all.findIndex((g) => g.name === turn?.genre);
    const genre = on.find((g) => all.indexOf(g) > was) ?? on[0];
    const { rows, next } = nextPart(genre.authors, places.current.get(genre.name) ?? 0, window.innerWidth > window.innerHeight ? WIDE_TURN : TALL_TURN);
    places.current.set(genre.name, next);
    setTurn({ n: (turn?.n ?? 0) + 1, genre: genre.name, color: COLORS[all.indexOf(genre) % COLORS.length], rows });
  };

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
          <div className="flex items-center gap-[1em] p-[0.7em] landscape:block landscape:p-0">
            <Timer end={end} onReset={() => setEnd(timerEnd(true))} />
            <LiveBar show={show.name} className="flex flex-wrap landscape:hidden" />
          </div>
          <div className="flex flex-col gap-[0.7em] px-[1em] pb-[0.8em] landscape:min-h-0 landscape:flex-1 landscape:justify-evenly landscape:px-[1.5em] landscape:py-[1em]">
            {turn && (
              <header key={turn.n} className="animate-in duration-700 fade-in slide-in-from-left-8">
                <p className="text-[1em] font-bold uppercase tracking-[0.12em] text-[#d3182c] landscape:text-[1.1em]">Now showing</p>
                <h1 className={`${DISPLAY} text-balance text-[2.1em] font-extrabold leading-[0.98] tracking-tight landscape:text-[3.3em]`} style={{ color: color.deep }}>{turn.genre}</h1>
              </header>
            )}
            {promos.length > 0 && <Prices promos={promos.map((p) => p.text)} />}
          </div>
          <Shipping thing={show.slug === "dvds" ? "DVDs" : "books"} />
        </aside>

        <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" style={{ background: `radial-gradient(circle at 70% 10%, ${color.bright}, ${color.deep} 80%)` }}>
          <div className="stream-sweep absolute -inset-y-1/4 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/10 to-transparent" aria-hidden />
          <LiveBar show={show.name} className="relative z-20 hidden bg-black/35 px-[1.6em] py-[0.7em] landscape:flex" />
          {turn ? (
            <div key={turn.n} className="relative flex min-h-0 flex-1 flex-col">
              <Authors turn={turn} speed={SPEEDS[saved.speed]} paused={paused || settings} onDone={advance} />
              <Intro genre={turn.genre} color={turn.color} covers={Array.from(new Set(turn.rows.flatMap((r) => r.titles.map((t) => t.cover)))).slice(0, 5)} />
            </div>
          ) : (
            <p className="m-auto max-w-[80%] text-center text-[1.6em]">
              {data ? "Nothing in the inventory for this show yet. Tap to choose another show." : isError ? "Can't reach the site. Trying again…" : "Loading…"}
            </p>
          )}
        </section>
        <button
          type="button"
          className={`absolute bottom-3 right-3 z-20 min-h-11 rounded-full bg-black/70 px-4 text-sm transition-opacity duration-700 focus-visible:opacity-100 ${hint ? "" : "opacity-0"}`}
        >
          Tap for settings
        </button>
      </main>

      <Dialog open={settings} onOpenChange={setSettings}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader className="text-left">
            <DialogTitle>{show.name}</DialogTitle>
            <DialogDescription>It follows your inventory. Sold items drop off by themselves.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" variant="outline" onClick={() => go("/live")}>Change show</Button>
            <Button className="min-h-11" onClick={() => { setPaused(!paused); setSettings(false); }}>{paused ? "Start scrolling" : "Pause scrolling"}</Button>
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
