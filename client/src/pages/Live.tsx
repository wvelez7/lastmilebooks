import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import { nextPart, SHOWS } from "@shared/stream";
import type { ShowSlug, StreamAuthor, StreamData, StreamGenre } from "@shared/stream";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// The stream display: pick a show, and its genres, authors and titles scroll by
// themselves. Made to be filmed from a tablet or added to streaming software, so the
// words are as big as the screen allows and the settings stay out of sight until a tap.
// Each show has its own address (/#/live/history).

const COLORS = ["#1f4d2e", "#1d3461", "#7a1f2b", "#0f5257", "#4b2354", "#7d3410"];
const SPEEDS = { Slow: 0.02, Normal: 0.032, Fast: 0.055 }; // screen heights a second
type Speed = keyof typeof SPEEDS;
const REST = 3500; // ms to read the first and last screens

// Only genres someone ticked or unticked are saved, so a new one in the sheet shows up by itself.
interface Saved { speed: Speed; picks: Partial<Record<ShowSlug, Record<string, boolean>>> }
const SAVED_KEY = "lmb_stream_shows";
function readSaved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "{}");
    return { speed: s.speed in SPEEDS ? s.speed : "Normal", picks: s.picks ?? {} };
  } catch {
    return { speed: "Normal", picks: {} };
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

interface Turn { n: number; genre: string; color: string; authors: StreamAuthor[] }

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
      const rest = far > 0 ? REST : REST + turn.authors.length * 700; // it all fits, so give time to read it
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
        {turn.authors.map((a) => (
          <li key={`${a.name}|${a.titles[0]}`} className="pb-[0.5em] text-[min(7.6vw,6.5vh)] leading-[1.15] [overflow-wrap:anywhere] landscape:text-[min(4.4vw,8.5vh)]">
            {a.name ? (
              <>
                <p className="font-bold">{a.name}</p>
                {a.titles.map((t) => <p key={t} className="mt-[0.15em] pl-[0.6em] -indent-[0.6em] text-[0.72em] text-[#ffe3a0]">{t}</p>)}
              </>
            ) : (
              <p className="font-bold">{a.titles[0]}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ShowPicker({ genres, saved, onPick }: { genres: StreamGenre[] | undefined; saved: Saved; onPick: (show: ShowSlug) => void }) {
  return (
    <main className="flex min-h-[100dvh] flex-col justify-center gap-6 px-4 py-8 text-white sm:px-10" style={{ backgroundColor: COLORS[0] }}>
      <h1 className="font-serif text-4xl font-bold sm:text-5xl">Which show are you starting?</h1>
      <div className="grid gap-3 sm:grid-cols-2">
        {SHOWS.map((s, i) => (
          <button
            key={s.slug}
            type="button"
            className={`min-h-24 rounded-xl border-2 border-white/30 px-6 py-4 text-left text-2xl font-bold hover:border-white focus-visible:border-white sm:min-h-32 sm:text-3xl ${s.slug === "all" ? "sm:col-span-2" : ""}`}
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
  if (!show) return <ShowPicker genres={data?.genres} saved={saved} onPick={(slug) => go(`/live/${slug}`)} />;
  // Keyed, so each show starts from its own beginning.
  return <Display key={show.slug} show={show} data={data} isError={isError} saved={saved} save={save} go={go} />;
}

interface DisplayProps { show: (typeof SHOWS)[number]; data: StreamData | undefined; isError: boolean; saved: Saved; save: (s: Saved) => void; go: (to: string) => void }
function Display({ show, data, isError, saved, save, go }: DisplayProps) {
  useAwake();
  const [turn, setTurn] = useState<Turn | null>(null);
  const [paused, setPaused] = useState(false);
  const [settings, setSettings] = useState(false);
  const [hint, setHint] = useState(true);
  const places = useRef(new Map<string, number>()); // how far down each genre's list it has got

  const all = data?.genres ?? [];
  const on = all.filter((g) => inShow(g, show.slug, saved));

  // A sale shows up when its genre next comes round, so names never jump while being read.
  const advance = () => {
    if (on.length === 0) return setTurn(null);
    const was = all.findIndex((g) => g.name === turn?.genre);
    const genre = on.find((g) => all.indexOf(g) > was) ?? on[0];
    const { authors, next } = nextPart(genre.authors, places.current.get(genre.name) ?? 0);
    places.current.set(genre.name, next);
    setTurn({ n: (turn?.n ?? 0) + 1, genre: genre.name, color: COLORS[all.indexOf(genre) % COLORS.length], authors });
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
        {turn ? (
          <div key={turn.n} className="flex min-h-0 flex-1 animate-in flex-col gap-[2vh] px-[5vw] pt-[3vh] duration-700 fade-in landscape:flex-row landscape:gap-[4vw]">
            <header className="shrink-0 border-b-4 border-[#ffd873] pb-[2vh] landscape:flex landscape:w-[38%] landscape:flex-col landscape:justify-center landscape:border-b-0 landscape:border-r-4 landscape:pr-[3vw]">
              <p className="text-[min(5vw,3.5vh)] font-medium text-[#ffd873] landscape:text-[min(2.6vw,5vh)]">{show.name}</p>
              <h1 className="text-balance font-serif text-[min(13vw,9vh)] font-bold leading-none landscape:text-[min(6.4vw,15vh)]">{turn.genre}</h1>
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
