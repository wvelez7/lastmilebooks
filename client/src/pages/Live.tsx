import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import { nextPart, SHOWS } from "@shared/stream";
import type { ShowSlug, StreamData, StreamGenre, StreamRow } from "@shared/stream";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// The stream display: pick a show, and its genres, authors and titles scroll by
// themselves. Made to be filmed from a tablet or added to streaming software, so the
// words are as big as the screen allows and the settings stay out of sight until a tap.
// Each show has its own address (/#/live/history).

const COLORS = ["#1f4d2e", "#1d3461", "#7a1f2b", "#0f5257", "#4b2354", "#7d3410"];
const SPEEDS = { Slow: 0.03, Normal: 0.045, Fast: 0.07 }; // screen heights a second
type Speed = keyof typeof SPEEDS;
// Rows before the next genre: about two minutes at normal speed, either way up.
const WIDE_TURN = 14;
const TALL_TURN = 24;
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
      className={`ml-[5vw] mt-[2vh] min-h-11 shrink-0 self-start rounded-[0.2em] px-[0.35em] text-[min(13vw,7vh)] font-bold leading-[1.3] tabular-nums landscape:absolute landscape:left-0 landscape:top-0 landscape:z-10 landscape:mt-[3vh] landscape:text-[min(6vw,12vh)] ${left === 0 ? "animate-pulse bg-[#ffd873] text-black" : "bg-black/35"}`}
    >
      {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
    </button>
  );
}

interface Turn { n: number; genre: string; color: string; rows: StreamRow[] }

function Row({ row, flip }: { row: StreamRow; flip: boolean }) {
  const [broken, setBroken] = useState<string[]>([]);
  const books = row.titles.filter((t) => !broken.includes(t.cover)); // no picture, no book
  if (books.length === 0) return null;
  const covers = books.map((t) => (
    // One shape for all, so nothing moves when a picture arrives.
    <img key={t.cover} src={t.cover} alt="" onError={() => setBroken((b) => [...b, t.cover])} className="aspect-[2/3] h-[min(21vh,42vw)] shrink-0 rounded-[0.1em] bg-black/20 object-cover shadow-lg shadow-black/40 landscape:h-[min(36vh,24vw)]" />
  ));
  const words = (
    <div className="min-w-0">
      {row.name && <p className="font-bold">{row.name}</p>}
      {books.map((t) => <p key={t.cover} className={row.name ? "mt-[0.15em] pl-[0.6em] -indent-[0.6em] text-[0.72em] text-[#ffe3a0]" : "font-bold"}>{t.title}</p>)}
      {row.about && <p className="mt-[0.5em] text-[0.58em] leading-[1.25]">{row.about}</p>}
    </div>
  );
  return (
    <li className="pb-[0.8em] text-[min(7.6vw,6.5vh)] leading-[1.15] [overflow-wrap:anywhere] landscape:text-[min(4.4vw,8.5vh)]">
      {books.length === 1 ? (
        <div className={`flex items-center gap-[0.6em] ${flip ? "flex-row-reverse justify-between" : ""}`}>{covers}{words}</div>
      ) : (
        <>
          {words}
          <div className="mt-[0.4em] flex gap-[0.4em]">{covers}</div>
        </>
      )}
    </li>
  );
}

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
      const total = travel + rest * 2;
      const to = `translateY(${-far}px)`;
      const a = ul.animate(
        [{ transform: "translateY(0)" }, { transform: "translateY(0)", offset: rest / total }, { transform: to, offset: 1 - rest / total }, { transform: to }],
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
    <div ref={frame} className="min-h-0 flex-1 overflow-hidden">
      <ul ref={list} className="py-[1vh]">
        {turn.rows.map((r, i) => <Row key={i} row={r} flip={i % 2 === 1} />)}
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
    <main className="flex min-h-[100dvh] flex-col justify-center gap-6 px-4 py-8 text-white sm:px-10" style={{ backgroundColor: COLORS[0] }}>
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
            style={{ backgroundColor: COLORS[(i + 1) % COLORS.length] }}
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

  const fullScreen = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

  return (
    <>
      <main
        className="fixed inset-0 flex cursor-pointer select-none flex-col overflow-hidden text-white transition-colors duration-700"
        style={{ backgroundColor: turn?.color ?? COLORS[0], paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}
        onClick={() => setSettings(true)}
      >
        <Timer end={end} onReset={() => setEnd(timerEnd(true))} />
        {turn ? (
          <div key={turn.n} className="flex min-h-0 flex-1 animate-in flex-col gap-[2vh] px-[5vw] pt-[3vh] duration-700 fade-in landscape:flex-row landscape:gap-[4vw]">
            <header className="shrink-0 border-b-4 border-[#ffd873] pb-[2vh] landscape:flex landscape:w-[38%] landscape:flex-col landscape:justify-center landscape:border-b-0 landscape:border-r-4 landscape:pb-[3vh] landscape:pr-[3vw] landscape:pt-[17vh]">
              <p className="text-[min(5vw,3.5vh)] font-medium text-[#ffd873] landscape:text-[min(2.6vw,5vh)]">{show.name}</p>
              <h1 className="text-balance font-serif text-[min(13vw,9vh)] font-bold leading-none landscape:text-[min(5.6vw,11vh)]">{turn.genre}</h1>
              <div className="mt-[1.5vh] flex flex-wrap items-center gap-x-[3vw] gap-y-[1vh] landscape:mt-[3vh] landscape:flex-col landscape:items-start">
                {promos.map((p) => (
                  <p key={p.text} className={`rounded-[0.2em] bg-[#ffd873] px-[0.4em] py-[0.1em] font-bold leading-[1.2] text-black ${promos.length > 2 ? "text-[min(4.6vw,3.2vh)] landscape:text-[min(2.6vw,5vh)]" : "text-[min(6.2vw,4.2vh)] landscape:text-[min(3.7vw,7.5vh)]"}`}>{p.text}</p>
                ))}
                <p className="text-balance text-[min(4.6vw,3vh)] font-medium leading-tight landscape:text-[min(2.3vw,4.6vh)]">Buy more {show.slug === "dvds" ? "DVDs" : "books"} to save on shipping</p>
              </div>
            </header>
            <Authors turn={turn} speed={SPEEDS[saved.speed]} paused={paused || settings} onDone={advance} />
          </div>
        ) : (
          <p className="m-auto max-w-[80vw] text-center text-2xl">
            {data ? "Nothing in the inventory for this show yet. Tap to choose another show." : isError ? "Can't reach the site. Trying again…" : "Loading…"}
          </p>
        )}
        <button
          type="button"
          className={`absolute right-3 top-3 min-h-11 rounded-full bg-black/50 px-4 text-sm transition-opacity duration-700 focus-visible:opacity-100 ${hint ? "" : "opacity-0"}`}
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
