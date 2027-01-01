import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { nextAuthors } from "@shared/stream";
import type { StreamAuthor, StreamData, StreamGenre } from "@shared/stream";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// The stream display: the genres and authors in the garage boxes, scrolling by
// themselves. Made to be filmed from a tablet or added to streaming software, so the
// words are as big as the screen allows and the settings stay out of sight until a tap.

const COLORS = ["#1f4d2e", "#1d3461", "#7a1f2b", "#0f5257", "#4b2354", "#7d3410"];
const SPEEDS = { Slow: 2200, Normal: 1500, Fast: 900 }; // ms for one author to pass
type Speed = keyof typeof SPEEDS;

interface Saved { speed: Speed; hidden: string[] } // hidden, so a new genre in the sheet shows up by itself
const SAVED_KEY = "lmb_stream";
function readSaved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "{}");
    return { speed: s.speed in SPEEDS ? s.speed : "Normal", hidden: Array.isArray(s.hidden) ? s.hidden : [] };
  } catch {
    return { speed: "Normal", hidden: [] };
  }
}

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

interface Turn { n: number; genre: string; books: number; color: string; authors: StreamAuthor[] }

function Authors({ turn, pace, paused, onDone }: { turn: Turn; pace: number; paused: boolean; onDone: () => void }) {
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
      const rest = pace * 1.5; // time to read the first and last screens
      const travel = far > 0 ? (far / (ul.offsetHeight / Math.max(1, turn.authors.length))) * pace : Math.min(turn.authors.length, 5) * pace * 0.6;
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
  }, [turn, pace]);

  useEffect(() => {
    if (paused) moving.current?.pause();
    else if (moving.current?.playState === "paused") moving.current.play();
  }, [paused]);

  return (
    <div ref={frame} className="min-h-0 flex-1 overflow-hidden">
      <ul ref={list} className="py-[1vh]">
        {turn.authors.map((a) => (
          <li key={a.name} className="flex flex-wrap items-baseline gap-x-[0.5em] py-[0.16em] text-[min(8.5vw,7.5vh)] font-semibold leading-[1.1] landscape:text-[min(5vw,10vh)]">
            <span className="min-w-0 [overflow-wrap:anywhere]">{a.name}</span>
            {a.books > 1 && <span className="whitespace-nowrap text-[0.55em] font-medium text-[#ffd873]">{a.books} books</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Every genre, always moving along the bottom, for anyone who just joined.
function GenreStrip({ genres }: { genres: StreamGenre[] }) {
  const names = genres.map((g) => g.name);
  const half = Array.from({ length: Math.ceil(12 / names.length) }, () => names).flat();
  return (
    <div className="shrink-0 overflow-hidden whitespace-nowrap bg-black/30 py-[1.4vh] text-[min(5vw,4vh)] font-medium" aria-hidden>
      <div className="inline-block animate-[stream-strip_linear_infinite]" style={{ animationDuration: `${half.length * 3.5}s` }}>
        {[...half, ...half].map((n, i) => (
          <span key={i}>{n}<span className="mx-[0.6em] text-[#ffd873]">•</span></span>
        ))}
      </div>
    </div>
  );
}

export default function Live() {
  useAwake();
  const { data, isError } = useQuery<StreamData>({ queryKey: ["/api/stream"], refetchInterval: 60_000, refetchIntervalInBackground: true, retry: true, retryDelay: 5000 });
  const [saved, setSaved] = useState(readSaved);
  const [turn, setTurn] = useState<Turn | null>(null);
  const [paused, setPaused] = useState(false);
  const [settings, setSettings] = useState(false);
  const [hint, setHint] = useState(true);
  const places = useRef(new Map<string, number>()); // how far down each genre's list it has got

  const all = (data?.genres ?? []).filter((g) => g.authors.length > 0);
  const on = all.filter((g) => !saved.hidden.includes(g.name));

  // A sale shows up when its genre next comes round, so names never jump while being read.
  const advance = () => {
    if (on.length === 0) return setTurn(null);
    const was = all.findIndex((g) => g.name === turn?.genre);
    const genre = on.find((g) => all.indexOf(g) > was) ?? on[0];
    const { authors, next } = nextAuthors(genre.authors, places.current.get(genre.name) ?? 0);
    places.current.set(genre.name, next);
    setTurn({ n: (turn?.n ?? 0) + 1, genre: genre.name, books: genre.books, color: COLORS[all.indexOf(genre) % COLORS.length], authors });
  };

  const showing = turn !== null && on.some((g) => g.name === turn.genre);
  useEffect(() => {
    if (!showing && (turn || on.length > 0)) advance();
  }, [showing, on.length]);

  useEffect(() => {
    const t = setTimeout(() => setHint(false), 6000);
    return () => clearTimeout(t);
  }, []);

  const save = (s: Saved) => {
    setSaved(s);
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(s));
    } catch { /* private window: it lasts until the page closes */ }
  };
  const fullScreen = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

  return (
    <>
      <main
        className="fixed inset-0 flex cursor-pointer select-none flex-col overflow-hidden text-white transition-colors duration-700"
        style={{ backgroundColor: turn?.color ?? COLORS[0], paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}
        onClick={() => setSettings(true)}
      >
        {turn ? (
          <>
            <div key={turn.n} className="flex min-h-0 flex-1 animate-in flex-col gap-[2vh] px-[5vw] pt-[3vh] duration-700 fade-in landscape:flex-row landscape:gap-[4vw]">
              <header className="shrink-0 border-b-4 border-[#ffd873] pb-[2vh] landscape:flex landscape:w-[38%] landscape:flex-col landscape:justify-center landscape:border-b-0 landscape:border-r-4 landscape:pr-[3vw]">
                <p className="text-[min(5vw,3.5vh)] font-medium text-[#ffd873] landscape:text-[min(2.6vw,5vh)]">Available now</p>
                <h1 className="text-balance font-serif text-[min(13vw,9vh)] font-bold leading-none landscape:text-[min(6.4vw,15vh)]">{turn.genre}</h1>
                <p className="mt-[1vh] text-[min(5.5vw,4vh)] landscape:text-[min(3vw,6vh)]">{turn.books.toLocaleString()} {turn.books === 1 ? "book" : "books"}</p>
              </header>
              <Authors turn={turn} pace={SPEEDS[saved.speed]} paused={paused || settings} onDone={advance} />
            </div>
            <GenreStrip genres={on} />
          </>
        ) : (
          <p className="m-auto max-w-[80vw] text-center text-2xl">
            {data ? (all.length ? "Every genre is turned off. Tap to choose some." : "There are no books in the boxes yet.") : isError ? "Can't reach the site. Trying again…" : "Loading…"}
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
            <DialogTitle>Stream display</DialogTitle>
            <DialogDescription>It follows your inventory. Sold books drop off by themselves.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" onClick={() => { setPaused(!paused); setSettings(false); }}>{paused ? "Start scrolling" : "Pause scrolling"}</Button>
            {document.fullscreenEnabled && <Button variant="outline" className="min-h-11" onClick={() => { fullScreen(); setSettings(false); }}>{document.fullscreenElement ? "Leave full screen" : "Full screen"}</Button>}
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
            <legend className="font-medium">Genres to show</legend>
            {all.map((g) => (
              <label key={g.name} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input
                  type="checkbox"
                  className="h-5 w-5"
                  checked={!saved.hidden.includes(g.name)}
                  onChange={(e) => save({ ...saved, hidden: e.target.checked ? saved.hidden.filter((h) => h !== g.name) : [...saved.hidden, g.name] })}
                />
                {g.name} <span className="text-sm text-muted-foreground">{g.books.toLocaleString()}</span>
              </label>
            ))}
          </fieldset>
        </DialogContent>
      </Dialog>
    </>
  );
}
